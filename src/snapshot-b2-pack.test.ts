import { expect, test } from "bun:test";
import { fetchPackfileRange, packSnapshotFiles } from "./snapshot-b2-pack";

const enc = new TextEncoder();
const dec = new TextDecoder();

test("packSnapshotFiles concatenates files and records exact offsets, lengths, and sha256", () => {
  const files = [
    { path: "bots/alpha.bot", bytes: enc.encode("alpha-content"), sha256: "sha-alpha" },
    { path: "empty.txt", bytes: new Uint8Array(0), sha256: "sha-empty" },
    { path: "planners/beta.plan", bytes: enc.encode("beta-payload-12345"), sha256: "sha-beta" },
  ];

  const { packfile, manifest, totalBytes } = packSnapshotFiles(files);
  expect(totalBytes).toBe("alpha-content".length + "beta-payload-12345".length);
  expect(packfile.byteLength).toBe(totalBytes);

  expect(manifest).toEqual({
    "bots/alpha.bot": { offset: 0, length: 13, sha256: "sha-alpha" },
    "empty.txt": { offset: 13, length: 0, sha256: "sha-empty" },
    "planners/beta.plan": { offset: 13, length: 18, sha256: "sha-beta" },
  });

  const alphaEntry = manifest["bots/alpha.bot"];
  expect(dec.decode(packfile.subarray(alphaEntry.offset, alphaEntry.offset + alphaEntry.length))).toBe("alpha-content");

  const betaEntry = manifest["planners/beta.plan"];
  expect(dec.decode(packfile.subarray(betaEntry.offset, betaEntry.offset + betaEntry.length))).toBe("beta-payload-12345");
});

test("fetchPackfileRange sends HTTP Range header, caches via caches.default, and serves cache hits", async () => {
  const { packfile, manifest } = packSnapshotFiles([
    { path: "a.txt", bytes: enc.encode("hello-world"), sha256: "sha-a" },
    { path: "b.txt", bytes: enc.encode("second-file-body"), sha256: "sha-b" },
  ]);

  const cacheStore = new Map<string, Response>();
  const fakeCache = {
    async match(req: Request) {
      const hit = cacheStore.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request, res: Response) {
      cacheStore.set(req.url, res.clone());
    },
  };

  const originalFetch = globalThis.fetch;
  const originalCaches = (globalThis as any).caches;
  const fetchCalls: Array<{ url: string; auth: string | null; range: string | null }> = [];

  (globalThis as any).caches = { default: fakeCache };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    fetchCalls.push({ url, auth: headers.get("Authorization"), range });

    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
    if (!match) return new Response("bad range", { status: 416 });
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(packfile.subarray(start, end + 1), { status: 206 });
  }) as unknown as typeof fetch;

  try {
    const entry = manifest["b.txt"];
    const first = await fetchPackfileRange("https://b2.example.com/file/bucket/pack.bin", "b2-token-123", entry.offset, entry.length);
    expect(dec.decode(first)).toBe("second-file-body");
    expect(fetchCalls).toEqual([
      {
        url: "https://b2.example.com/file/bucket/pack.bin",
        auth: "b2-token-123",
        range: `bytes=${entry.offset}-${entry.offset + entry.length - 1}`,
      },
    ]);

    // Verify Cache-Control header stored in caches.default.
    expect(cacheStore.size).toBe(1);
    const stored = [...cacheStore.values()][0];
    expect(stored.headers.get("Cache-Control")).toBe("public, max-age=86400, immutable");

    // Second fetch hits caches.default without calling origin fetch.
    const second = await fetchPackfileRange("https://b2.example.com/file/bucket/pack.bin", "b2-token-123", entry.offset, entry.length);
    expect(dec.decode(second)).toBe("second-file-body");
    expect(fetchCalls).toHaveLength(1);

    // Zero-length slice returns empty Uint8Array without fetching.
    const empty = await fetchPackfileRange("https://b2.example.com/file/bucket/pack.bin", "b2-token-123", 0, 0);
    expect(empty.byteLength).toBe(0);
    expect(fetchCalls).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as any).caches = originalCaches;
  }
});
