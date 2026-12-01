// Backblaze B2 blob store for agent snapshot files.
//
// Why B2 instead of D1 chunks: snapshot file bytes are immutable,
// content-addressed, and read by exact key — while the D1 row-write quota
// is the binding constraint (proven 2026-11-28: free-tier exhaustion under
// normal e2e load). Every extraction burns ~40 chunk-row inserts plus their
// future purge deletes; B2 absorbs the bytes and D1 keeps only tiny
// file-manifest rows (path/sha/size, still needed for listing, integrity,
// and crash-resume), cutting snapshot D1 writes roughly in half with zero
// schema changes.
//
// Complements snapshot-b2-pack.ts (single-blob packfile + Range reads),
// which stays available as a read-latency pack optimization: this module
// optimizes quota (no D1 chunk staging at all for new jobs) with one
// object per file during extraction.
//
// Object layout: snapshots/{teamId}/{orgId}/{channelId}/{jobId}/{path}
// (path is validatePath-constrained upstream; segments re-validated here
// so a bad caller can never traverse out of the snapshots/ root).
// Tenant-scoped URLs would make edge caching safe, but this module does not
// use it: caches.default proved hostile here (throws, then hangs under
// fan-out), and callers cache whole immutable payloads in isolate memory.
//
// Cleanup is a bucket lifecycle rule (hide 31d, delete 7d later — mirrors
// the 30d D1 retention), never code deletes: orphans from failed jobs
// age out on their own, and no purge path needs B2 write access.
//
// Auth: Backblaze native API (b2_authorize_account), account token cached
// module-wide for 23h (tokens live 24h), refreshed once on 401. Upload
// URLs are cached and refreshed on 401/503 expiry. Env contract (all
// optional — B2 silently disables to pure-D1 behavior when incomplete):
// BACKBLAZE_SNAPSHOTS_KEY_ID, BACKBLAZE_SNAPSHOTS_APP_KEY,
// BACKBLAZE_SNAPSHOTS_BUCKET, BACKBLAZE_SNAPSHOTS_BUCKET_ID.

export interface B2SnapshotsEnv {
  BACKBLAZE_SNAPSHOTS_KEY_ID?: string;
  BACKBLAZE_SNAPSHOTS_APP_KEY?: string;
  BACKBLAZE_SNAPSHOTS_BUCKET?: string;
  BACKBLAZE_SNAPSHOTS_BUCKET_ID?: string;
}

export function b2SnapshotsConfigured(env: B2SnapshotsEnv | undefined): boolean {
  return Boolean(
    env?.BACKBLAZE_SNAPSHOTS_KEY_ID &&
      env.BACKBLAZE_SNAPSHOTS_APP_KEY &&
      env.BACKBLAZE_SNAPSHOTS_BUCKET &&
      env.BACKBLAZE_SNAPSHOTS_BUCKET_ID,
  );
}

const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;

// Pure: deterministic tenant-scoped object key. Throws on unsafe segments
// (fail loud: object keys must never traverse out of snapshots/).
export function b2ObjectKey(
  teamId: string,
  orgId: string,
  channelId: string,
  jobId: string,
  path: string,
): string {
  for (const [name, seg] of [
    ["teamId", teamId],
    ["orgId", orgId],
    ["channelId", channelId],
    ["jobId", jobId],
  ] as const) {
    if (!SAFE_SEGMENT.test(seg)) throw new Error(`unsafe B2 key segment ${name}`);
  }
  const parts = path.split("/");
  if (!parts.length || parts.some((p) => !SAFE_SEGMENT.test(p) || p === "." || p === "..")) {
    throw new Error("unsafe B2 object path");
  }
  return `snapshots/${teamId}/${orgId}/${channelId}/${jobId}/${path}`;
}

interface B2Auth {
  apiUrl: string;
  authToken: string;
  downloadUrl: string;
  expiresAt: number;
  uploadUrl?: string;
  uploadToken?: string;
}

// B2 account tokens live 24h; refresh an hour early. Module-level (isolate)
// cache like the repo's token caches; single account per worker.
const B2_AUTH_TTL_MS = 23 * 60 * 60 * 1000;
let cachedAuth: B2Auth | null = null;

function requireB2Env(env: B2SnapshotsEnv): {
  keyId: string;
  appKey: string;
  bucket: string;
  bucketId: string;
} {
  const keyId = env.BACKBLAZE_SNAPSHOTS_KEY_ID;
  const appKey = env.BACKBLAZE_SNAPSHOTS_APP_KEY;
  const bucket = env.BACKBLAZE_SNAPSHOTS_BUCKET;
  const bucketId = env.BACKBLAZE_SNAPSHOTS_BUCKET_ID;
  if (!keyId || !appKey || !bucket || !bucketId) throw new Error("B2 snapshots not configured");
  return { keyId, appKey, bucket, bucketId };
}

async function b2Authorize(env: B2SnapshotsEnv, force = false): Promise<B2Auth> {
  if (!force && cachedAuth && cachedAuth.expiresAt > Date.now()) return cachedAuth;
  const { keyId, appKey } = requireB2Env(env);
  const res = await fetch("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", {
    headers: { Authorization: `Basic ${btoa(`${keyId}:${appKey}`)}` },
  });
  if (!res.ok) throw new Error(`B2 authorize failed (${res.status})`);
  const data = (await res.json()) as any;
  cachedAuth = {
    apiUrl: String(data.apiUrl),
    authToken: String(data.authorizationToken),
    downloadUrl: String(data.downloadUrl),
    expiresAt: Date.now() + B2_AUTH_TTL_MS,
  };
  return cachedAuth;
}

async function b2UploadUrl(env: B2SnapshotsEnv, auth: B2Auth, force = false): Promise<void> {
  if (!force && auth.uploadUrl && auth.uploadToken) return;
  // Bucket id rides in config (not a list_buckets call): bucket-scoped app
  // keys lack the list capability, and the id never changes.
  const { bucketId } = requireB2Env(env);
  const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
    method: "POST",
    headers: { Authorization: auth.authToken, "Content-Type": "application/json" },
    body: JSON.stringify({ bucketId }),
  });
  if (!res.ok) throw new Error(`B2 upload URL failed (${res.status})`);
  const data = (await res.json()) as any;
  auth.uploadUrl = String(data.uploadUrl);
  auth.uploadToken = String(data.authorizationToken);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}

// Uploads one immutable snapshot file. Retries once through a full
// re-authorization (expired upload URLs fail 401/503); throws after that
// so the caller can fall back to D1 chunks.
export async function b2PutSnapshotFile(
  env: B2SnapshotsEnv,
  objectKey: string,
  bytes: Uint8Array,
): Promise<void> {
  requireB2Env(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const auth = await b2Authorize(env, attempt > 0);
    await b2UploadUrl(env, auth, attempt > 0);
    const sha1 = hex(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes as BufferSource)));
    const res = await fetch(auth.uploadUrl!, {
      method: "POST",
      headers: {
        Authorization: auth.uploadToken!,
        "X-Bz-File-Name": encodeURIComponent(objectKey),
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "X-Bz-Content-Sha1": sha1,
      },
      body: bytes as BodyInit,
    });
    if (res.ok) return;
    if (res.status !== 401 && res.status !== 503) {
      throw new Error(`B2 upload failed (${res.status}) for ${objectKey}`);
    }
  }
  throw new Error(`B2 upload failed after re-auth for ${objectKey}`);
}

// Per-GET wall budget: a stalled B2 connection must fail loud (retryable by
// the caller) instead of hanging the worker into a wall-limit kill (proven
// live: hung snapshot reads under fan-out with no error and no retry).
const B2_GET_TIMEOUT_MS = 10_000;
async function fetchWithTimeout(url: string, init: RequestInit, ms = B2_GET_TIMEOUT_MS): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("B2 download timed out")), ms);
    });
    return (await Promise.race([fetch(url, init), timeout])) as Response;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Downloads one file. Returns null on 404 (absent object — caller falls
// back to D1 chunks for mixed jobs); throws on anything else. Transient
// throttle/expired-token responses (429/503/401) and timeouts retry once
// through a full re-authorization, then throw loud so the caller (and its
// broker retries) can heal instead of hanging.
//
// Deliberately no edge (caches.default) caching here: isolate-level result
// caching lives in the caller (whole immutable payload, plain Map), and the
// edge cache proved hostile in this environment (throws on some zone
// attachments, hangs under concurrent fan-out) while buying nothing once
// the caller caches whole results.
export async function b2GetSnapshotFile(
  env: B2SnapshotsEnv,
  objectKey: string,
): Promise<Uint8Array | null> {
  const { bucket } = requireB2Env(env);
  const path = objectKey
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const auth = await b2Authorize(env, attempt > 0);
    const url = `${auth.downloadUrl}/file/${bucket}/${path}`;
    let res: Response;
    try {
      res = await fetchWithTimeout(url, { headers: { Authorization: auth.authToken } });
    } catch (err) {
      lastErr = err;
      continue;
    }
    if (res.status === 404) return null;
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    if (res.status === 429 || res.status === 503 || res.status === 401) {
      lastErr = new Error(`B2 download failed (${res.status}) for ${objectKey}`);
      continue;
    }
    throw new Error(`B2 download failed (${res.status}) for ${objectKey}`);
  }
  throw lastErr instanceof Error ? lastErr : new Error(`B2 download failed after retry for ${objectKey}`);
}

// Test seam: reset module auth state between cases.
export function __resetB2AuthForTests(): void {
  cachedAuth = null;
}
