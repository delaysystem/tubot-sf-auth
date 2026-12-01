import { afterEach, expect, test } from "bun:test";
import {
  __resetB2AuthForTests,
  b2GetSnapshotFile,
  b2ObjectKey,
  b2PutSnapshotFile,
  b2SnapshotsConfigured,
} from "./snapshot-b2-store";

const ENV = {
  BACKBLAZE_SNAPSHOTS_KEY_ID: "test-key-id",
  BACKBLAZE_SNAPSHOTS_APP_KEY: "test-app-key",
  BACKBLAZE_SNAPSHOTS_BUCKET: "test-bucket",
  BACKBLAZE_SNAPSHOTS_BUCKET_ID: "test-bucket-id",
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  __resetB2AuthForTests();
});

test("b2ObjectKey builds deterministic tenant-scoped paths", () => {
  expect(b2ObjectKey("t1", "o1", "c1", "job-1", "bots/a.bot")).toBe(
    "snapshots/t1/o1/c1/job-1/bots/a.bot",
  );
  expect(b2ObjectKey("t1", "o1", "c1", "job-1", "bots/a.bot")).toBe(
    b2ObjectKey("t1", "o1", "c1", "job-1", "bots/a.bot"),
  );
});

test("b2ObjectKey rejects traversal and unsafe segments", () => {
  expect(() => b2ObjectKey("t1", "o1", "c1", "job-1", "../evil")).toThrow("unsafe B2 object path");
  expect(() => b2ObjectKey("t1", "o1", "c1", "job-1", "a/../../b")).toThrow("unsafe B2 object path");
  expect(() => b2ObjectKey("t1!", "o1", "c1", "job-1", "a.bot")).toThrow("unsafe B2 key segment");
});

test("b2SnapshotsConfigured requires all three values", () => {
  expect(b2SnapshotsConfigured(ENV)).toBe(true);
  expect(b2SnapshotsConfigured({})).toBe(false);
  expect(b2SnapshotsConfigured({ ...ENV, BACKBLAZE_SNAPSHOTS_APP_KEY: "" })).toBe(false);
  expect(b2SnapshotsConfigured(undefined)).toBe(false);
});

function mockB2(opts: { uploadFailures?: number; downloadStatus?: number } = {}) {
  const calls = { authorize: 0, uploadUrl: 0, uploads: [] as { name: string; sha1: string | null }[], downloads: 0 };
  let uploadFailuresLeft = opts.uploadFailures ?? 0;
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (url.endsWith("/b2api/v2/b2_authorize_account")) {
      calls.authorize++;
      return Response.json({ apiUrl: "https://api.test", authorizationToken: "auth-tok", downloadUrl: "https://dl.test" });
    }
    if (url.endsWith("/b2api/v2/b2_get_upload_url")) {
      calls.uploadUrl++;
      return Response.json({ uploadUrl: "https://up.test/upload", authorizationToken: "up-tok" });
    }
    if (url === "https://up.test/upload") {
      if (uploadFailuresLeft > 0) {
        uploadFailuresLeft--;
        return new Response("expired", { status: 401 });
      }
      const headers = new Headers(init?.headers);
      calls.uploads.push({ name: headers.get("X-Bz-File-Name") ?? "", sha1: headers.get("X-Bz-Content-Sha1") });
      return Response.json({ fileName: "x" });
    }
    if (url.startsWith("https://dl.test/file/")) {
      calls.downloads++;
      const status = opts.downloadStatus ?? 200;
      if (status !== 200) return new Response("nope", { status });
      return new Response("file-bytes");
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return calls;
}

test("b2PutSnapshotFile authorizes once and uploads with sha1 + encoded name", async () => {
  const calls = mockB2();
  const bytes = new TextEncoder().encode("hello");
  await b2PutSnapshotFile(ENV, "snapshots/t/o/c/j/bots/a.bot", bytes);
  await b2PutSnapshotFile(ENV, "snapshots/t/o/c/j/bots/b.bot", bytes);
  expect(calls.authorize).toBe(1);
  expect(calls.uploadUrl).toBe(1);
  expect(calls.uploads).toHaveLength(2);
  expect(calls.uploads[0].name).toBe("snapshots%2Ft%2Fo%2Fc%2Fj%2Fbots%2Fa.bot");
  const wantSha1 = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
  expect(calls.uploads[0].sha1).toBe(wantSha1);
});

test("b2PutSnapshotFile retries once through re-auth on 401", async () => {
  const calls = mockB2({ uploadFailures: 1 });
  await b2PutSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot", new TextEncoder().encode("x"));
  expect(calls.authorize).toBe(2);
  expect(calls.uploads).toHaveLength(1);
});

test("b2PutSnapshotFile throws after retry exhaustion", async () => {
  mockB2({ uploadFailures: 5 });
  await expect(
    b2PutSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot", new TextEncoder().encode("x")),
  ).rejects.toThrow("after re-auth");
});

test("b2GetSnapshotFile returns bytes, null on 404, throws otherwise", async () => {
  mockB2();
  const bytes = await b2GetSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot");
  expect(new TextDecoder().decode(bytes!)).toBe("file-bytes");
});

test("b2GetSnapshotFile maps 404 to null and 500 to throw", async () => {
  mockB2({ downloadStatus: 404 });
  expect(await b2GetSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot")).toBeNull();
  mockB2({ downloadStatus: 500 });
  await expect(b2GetSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot")).rejects.toThrow("B2 download failed (500)");
});

test("b2GetSnapshotFile never touches the edge Cache API (hostile: threw, then hung)", async () => {
  // Proven live 2026-11-29: caches.default threw for cross-origin B2 URLs
  // (500'd downloads), then hung under concurrent fan-out (stalled workers
  // with no error). Reads go straight to origin; repeat-read caching lives
  // in the caller's isolate-local whole-payload cache instead.
  mockB2();
  const realCaches = (globalThis as any).caches;
  let touched = false;
  (globalThis as any).caches = {
    default: new Proxy({}, { get: () => { touched = true; throw new Error("cache touched"); } }),
  };
  try {
    const bytes = await b2GetSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot");
    expect(new TextDecoder().decode(bytes!)).toBe("file-bytes");
    expect(touched).toBe(false);
  } finally {
    if (realCaches === undefined) delete (globalThis as any).caches;
    else (globalThis as any).caches = realCaches;
  }
});

test("b2GetSnapshotFile retries once through re-auth on 429/503, then throws loud", async () => {
  let downloads = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/b2api/v2/b2_authorize_account")) {
      return Response.json({ apiUrl: "https://api.test", authorizationToken: "auth-tok", downloadUrl: "https://dl.test" });
    }
    if (url.startsWith("https://dl.test/file/")) {
      downloads++;
      if (downloads === 1) return new Response("slow down", { status: 429 });
      return new Response("file-bytes");
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const bytes = await b2GetSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot");
  expect(new TextDecoder().decode(bytes!)).toBe("file-bytes");
  expect(downloads).toBe(2);
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/b2api/v2/b2_authorize_account")) {
      return Response.json({ apiUrl: "https://api.test", authorizationToken: "auth-tok", downloadUrl: "https://dl.test" });
    }
    if (url.startsWith("https://dl.test/file/")) return new Response("busy", { status: 503 });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  __resetB2AuthForTests();
  await expect(b2GetSnapshotFile(ENV, "snapshots/t/o/c/j/a.bot")).rejects.toThrow("B2 download failed (503)");
});
