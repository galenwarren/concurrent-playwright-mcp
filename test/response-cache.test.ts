import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handlePausedRequest,
  isCacheableRequest,
  isCacheableResponse,
  replayHeaders,
  ResponseCache,
  type CachedResponse,
  type FetchClient,
  type HeaderEntry,
  type PausedRequest,
} from "../src/response-cache";

const MB = 1024 * 1024;

function response(body: string, headers: HeaderEntry[] = []): CachedResponse {
  return { status: 200, headers, body: Buffer.from(body) };
}

describe("cacheability", () => {
  it("takes credential-free whole-resource GETs", () => {
    expect(isCacheableRequest("GET", { Accept: "*/*", Cookie: "a=b" })).toBe(true);
    expect(isCacheableRequest("POST", {})).toBe(false);
    expect(isCacheableRequest("GET", { Authorization: "Bearer x" })).toBe(false);
    expect(isCacheableRequest("GET", { range: "bytes=0-10" })).toBe(false);
  });

  it("stores 200s that set no cookies and aren't no-store, private, or credential-varying", () => {
    expect(
      isCacheableResponse(200, [{ name: "Cache-Control", value: "max-age=0, no-cache" }]),
    ).toBe(true);
    expect(isCacheableResponse(200, [{ name: "Vary", value: "Accept-Encoding" }])).toBe(true);
    expect(isCacheableResponse(304, [])).toBe(false);
    expect(isCacheableResponse(200, [{ name: "Set-Cookie", value: "a=b" }])).toBe(false);
    expect(isCacheableResponse(200, [{ name: "cache-control", value: "public, no-store" }])).toBe(
      false,
    );
    expect(isCacheableResponse(200, [{ name: "Cache-Control", value: "private=foo" }])).toBe(false);
    expect(isCacheableResponse(200, [{ name: "Vary", value: "Accept, Cookie" }])).toBe(false);
    expect(isCacheableResponse(200, [{ name: "vary", value: "*" }])).toBe(false);
  });

  it("replays headers without encoding, length, hop-by-hop, cookie, or pseudo ones", () => {
    expect(
      replayHeaders([
        { name: "Content-Type", value: "text/html" },
        { name: "Content-Encoding", value: "br" },
        { name: "content-length", value: "12" },
        { name: "Transfer-Encoding", value: "chunked" },
        { name: ":status", value: "200" },
        { name: "ETag", value: '"x"' },
      ]),
    ).toEqual([
      { name: "Content-Type", value: "text/html" },
      { name: "ETag", value: '"x"' },
    ]);
  });
});

describe("ResponseCache", () => {
  let dir: string;
  let now: number;
  const clock = (): number => now;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "response-cache-"));
    now = 1_000_000;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns what was stored, while it's no older than the reader accepts", async () => {
    const cache = await ResponseCache.open(dir, MB, clock);
    const stored = response("hello", [{ name: "Content-Type", value: "text/plain" }]);
    await cache.put("https://a.test/x", stored);

    now += 60_000;
    expect(await cache.get("https://a.test/x", 60_000)).toEqual(stored);
    // a reader with a shorter ttl doesn't accept the same entry
    expect(await cache.get("https://a.test/x", 59_999)).toBeUndefined();
    expect(await cache.get("https://a.test/other", 60_000)).toBeUndefined();
  });

  it("replaces an entry, keeping the size accounting right", async () => {
    const cache = await ResponseCache.open(dir, MB, clock);
    await cache.put("https://a.test/x", response("12345"));
    await cache.put("https://a.test/x", response("12"));
    expect(cache.totalBytes).toBe(2);
    expect((await cache.get("https://a.test/x", 1))?.body.toString()).toBe("12");
  });

  it("keeps concurrent stores of one url consistent", async () => {
    const cache = await ResponseCache.open(dir, MB, clock);
    await Promise.all(
      ["a", "bb", "ccc", "dddd"].map((body) => cache.put("https://a.test/x", response(body))),
    );
    expect(cache.totalBytes).toBe(4);
    expect((await cache.get("https://a.test/x", 1))?.body.toString()).toBe("dddd");
  });

  it("evicts the least recently used entries past the size cap", async () => {
    // 100 bytes in all, entries of up to 10
    const cache = await ResponseCache.open(dir, 100, clock);
    for (let i = 0; i < 10; i++) {
      await cache.put(`https://a.test/${String(i)}`, response("0123456789"));
    }
    // reading 0 makes 1 the least recently used
    expect(await cache.get("https://a.test/0", 1)).toBeDefined();
    await cache.put("https://a.test/new", response("0123456789"));

    expect(cache.totalBytes).toBe(100);
    expect(await cache.get("https://a.test/0", 1)).toBeDefined();
    expect(await cache.get("https://a.test/1", 1)).toBeUndefined();
    expect(await cache.get("https://a.test/new", 1)).toBeDefined();
  });

  it("skips a body over a tenth of the cap", async () => {
    const cache = await ResponseCache.open(dir, 100, clock);
    expect(cache.maxEntryBytes).toBe(10);
    await cache.put("https://a.test/big", response("01234567890"));
    expect(cache.totalBytes).toBe(0);
    expect(await cache.get("https://a.test/big", 1)).toBeUndefined();
  });

  it("finds its entries again after a restart, and clears out partial writes", async () => {
    const first = await ResponseCache.open(dir, MB, clock);
    await first.put("https://a.test/x", response("kept"));
    await writeFile(path.join(dir, "deadbeef.body"), "orphan");
    await writeFile(path.join(dir, "deadbeef.json.1234.tmp"), "partial");

    const second = await ResponseCache.open(dir, MB, clock);
    expect(second.totalBytes).toBe(4);
    expect((await second.get("https://a.test/x", 1))?.body.toString()).toBe("kept");
    expect((await readdir(dir)).sort()).toHaveLength(2);
  });
});

class FakeFetch implements FetchClient {
  readonly calls: string[] = [];
  body = Buffer.from("from the network");

  continueRequest(requestId: string, interceptResponse: boolean): Promise<void> {
    this.calls.push(`continue ${requestId}${interceptResponse ? " intercepting" : ""}`);
    return Promise.resolve();
  }

  fulfillRequest(requestId: string, response: CachedResponse): Promise<void> {
    this.calls.push(`fulfill ${requestId} ${response.body.toString()}`);
    return Promise.resolve();
  }

  getResponseBody(requestId: string): Promise<Buffer> {
    this.calls.push(`body ${requestId}`);
    return Promise.resolve(this.body);
  }
}

describe("handlePausedRequest", () => {
  let dir: string;
  let cache: ResponseCache;
  let fetch: FakeFetch;
  const url = "https://a.test/page";

  function paused(overrides: Partial<PausedRequest> = {}): PausedRequest {
    return { requestId: "r1", request: { url, method: "GET", headers: {} }, ...overrides };
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "response-cache-"));
    cache = await ResponseCache.open(dir, MB);
    fetch = new FakeFetch();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("sends a miss on, pausing at its response, then stores and lets the response through", async () => {
    await handlePausedRequest(paused(), fetch, cache, 60_000);
    await handlePausedRequest(
      paused({
        responseStatusCode: 200,
        responseHeaders: [
          { name: "Content-Type", value: "text/html" },
          { name: "Content-Encoding", value: "gzip" },
        ],
      }),
      fetch,
      cache,
      60_000,
    );
    expect(fetch.calls).toEqual(["continue r1 intercepting", "body r1", "continue r1"]);
    expect(await cache.get(url, 60_000)).toEqual({
      status: 200,
      headers: [{ name: "Content-Type", value: "text/html" }],
      body: Buffer.from("from the network"),
    });
  });

  it("answers a hit from the cache", async () => {
    await cache.put(url, response("cached"));
    await handlePausedRequest(paused(), fetch, cache, 60_000);
    expect(fetch.calls).toEqual(["fulfill r1 cached"]);
  });

  it("lets uncacheable requests through without pausing their responses", async () => {
    await cache.put(url, response("cached"));
    await handlePausedRequest(
      paused({ request: { url, method: "POST", headers: {} } }),
      fetch,
      cache,
      60_000,
    );
    expect(fetch.calls).toEqual(["continue r1"]);
  });

  it("doesn't store uncacheable or declared-too-big responses", async () => {
    const small = await ResponseCache.open(dir, 100);
    await handlePausedRequest(
      paused({ responseStatusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: "a" }] }),
      fetch,
      small,
      60_000,
    );
    await handlePausedRequest(
      paused({
        responseStatusCode: 200,
        responseHeaders: [{ name: "Content-Length", value: "11" }],
      }),
      fetch,
      small,
      60_000,
    );
    await handlePausedRequest(paused({ responseErrorReason: "Failed" }), fetch, small, 60_000);
    expect(fetch.calls).toEqual(["continue r1", "continue r1", "continue r1"]);
    expect(small.totalBytes).toBe(0);
  });

  it("logs a failed store and still lets the response through", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(fetch, "getResponseBody").mockRejectedValue(new Error("No resource with given id"));
    await handlePausedRequest(paused({ responseStatusCode: 200 }), fetch, cache, 60_000);
    expect(fetch.calls).toEqual(["continue r1"]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("No resource with given id"));
  });
});
