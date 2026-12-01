/**
 * Optional Backblaze B2 single-archive packfile + HTTP Range helper for agent snapshots.
 *
 * Packs all files of a snapshot into one immutable binary blob accompanied by a
 * compact `{ offset, length, sha256 }` manifest, and fetches individual files in
 * O(1) via HTTP `Range: bytes=<start>-<end>` fronted by `caches.default`.
 */

export interface SnapshotPackInput {
  path: string;
  bytes: Uint8Array;
  sha256: string;
}

export interface SnapshotPackEntry {
  offset: number;
  length: number;
  sha256: string;
}

export type SnapshotPackManifest = Record<string, SnapshotPackEntry>;

export interface SnapshotPackResult {
  packfile: Uint8Array;
  manifest: SnapshotPackManifest;
  totalBytes: number;
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=86400, immutable";

/**
 * Concatenates snapshot files into a single immutable binary packfile and
 * returns the packfile bytes alongside its compact offset/length manifest.
 */
export function packSnapshotFiles(files: Array<SnapshotPackInput>): SnapshotPackResult {
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.bytes.byteLength;
  }

  const packfile = new Uint8Array(totalBytes);
  const manifest: SnapshotPackManifest = {};
  let offset = 0;

  for (const file of files) {
    const length = file.bytes.byteLength;
    packfile.set(file.bytes, offset);
    manifest[file.path] = {
      offset,
      length,
      sha256: file.sha256,
    };
    offset += length;
  }

  return { packfile, manifest, totalBytes };
}

function getDefaultCache(): Cache | null {
  const g = globalThis as unknown as { caches?: { default?: Cache } };
  return g.caches?.default ?? null;
}

function buildRangeCacheKey(downloadUrl: string, offset: number, length: number): Request {
  const sep = downloadUrl.includes("?") ? "&" : "?";
  return new Request(`${downloadUrl}${sep}range=${offset}-${offset + length - 1}`, { method: "GET" });
}

/**
 * Fetches a single file slice from a B2 packfile in O(1) using HTTP Range
 * (`Range: bytes=${offset}-${offset + length - 1}`), fronted by `caches.default`
 * with `Cache-Control: public, max-age=86400, immutable`.
 */
export async function fetchPackfileRange(
  downloadUrl: string,
  authToken: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`Invalid packfile offset: ${offset}`);
  }
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`Invalid packfile length: ${length}`);
  }
  if (length === 0) {
    return new Uint8Array(0);
  }

  const cache = getDefaultCache();
  const cacheKey = cache ? buildRangeCacheKey(downloadUrl, offset, length) : null;

  if (cache && cacheKey) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return new Uint8Array(await cached.arrayBuffer());
    }
  }

  const rangeHeader = `bytes=${offset}-${offset + length - 1}`;
  const response = await fetch(downloadUrl, {
    method: "GET",
    headers: {
      Authorization: authToken,
      Range: rangeHeader,
    },
  });

  if (!response.ok && response.status !== 206) {
    throw new Error(`Packfile range fetch failed (${response.status}) for ${rangeHeader}`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());

  if (cache && cacheKey) {
    await cache.put(
      cacheKey,
      new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": IMMUTABLE_CACHE_CONTROL,
        },
      }),
    );
  }

  return bytes;
}
