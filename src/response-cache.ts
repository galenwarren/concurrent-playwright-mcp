import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, CDPSession, Page } from "playwright";

/** One response header, in CDP's `Fetch.HeaderEntry` shape. */
export interface HeaderEntry {
  name: string;
  value: string;
}

/** A cached response, as replayed to the browser. */
export interface CachedResponse {
  status: number;
  /** Headers to replay, without the ones {@link replayHeaders} drops. */
  headers: HeaderEntry[];
  /** The decoded body (CDP hands bodies over decoded, whatever the content-encoding). */
  body: Buffer;
}

/** What's stored beside a body: enough to replay the response and to check the entry. */
interface StoredMeta {
  url: string;
  storedAt: number;
  status: number;
  headers: HeaderEntry[];
}

/** Server-wide settings for a {@link ResponseCache}. */
export interface ResponseCacheOptions {
  /** Domains held to the strict rules, normalized (lowercase, no leading dot). Default: none. */
  strictDomains?: readonly string[];
  /** Clock, injectable for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

interface IndexEntry {
  storedAt: number;
  size: number;
}

/** Headers that don't describe a decoded, replayed body, or that would set state. */
const DROPPED_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
]);

/** Errors go to stderr — stdout is reserved for the JSON-RPC channel in stdio mode. */
function logError(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[concurrent-playwright-mcp] response cache: ${message}: ${detail}`);
}

function headerValue(headers: readonly HeaderEntry[], name: string): string | undefined {
  const values = headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value);
  return values.length > 0 ? values.join(", ") : undefined;
}

/** The comma-separated tokens of a header (directive names only, lowercased). */
function headerTokens(headers: readonly HeaderEntry[], name: string): string[] {
  return (headerValue(headers, name) ?? "")
    .split(",")
    .map((token) => (token.split("=", 1)[0] ?? "").trim().toLowerCase())
    .filter((token) => token !== "");
}

/**
 * Whether a request may be answered from (or stored in) the cache: GETs that carry no
 * credentials of their own and ask for the whole resource. Cookies don't count: whether a
 * response depends on them is {@link isCacheableResponse}'s call.
 */
export function isCacheableRequest(method: string, headers: Record<string, string>): boolean {
  if (method !== "GET") {
    return false;
  }
  const names = Object.keys(headers).map((name) => name.toLowerCase());
  return !names.includes("authorization") && !names.includes("range");
}

/**
 * Whether a response may be stored: a 200 that doesn't vary by credentials. Under the `strict`
 * rules it must also set no cookies and not be `no-store`. `private` never blocks it: every
 * session shares one browser profile and one user, and the cache isn't shared beyond them.
 * Freshness directives (`max-age`, `no-cache`, ...) are deliberately ignored: how long an entry
 * is served for is the session's cache TTL.
 */
export function isCacheableResponse(
  status: number,
  headers: readonly HeaderEntry[],
  { strict = false }: { strict?: boolean } = {},
): boolean {
  if (status !== 200) {
    return false;
  }
  if (
    strict &&
    (headerValue(headers, "set-cookie") !== undefined ||
      headerTokens(headers, "cache-control").includes("no-store"))
  ) {
    return false;
  }
  const vary = headerTokens(headers, "vary");
  return !vary.includes("*") && !vary.includes("cookie") && !vary.includes("authorization");
}

/**
 * Whether `hostname` is one of `domains` or a subdomain of one. Domains are expected normalized
 * (lowercase, no leading dot); the hostname is lowercased here.
 */
export function matchesDomain(hostname: string, domains: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** A response's headers as they're replayed: without encoding/length/hop-by-hop/cookie ones. */
export function replayHeaders(headers: readonly HeaderEntry[]): HeaderEntry[] {
  return headers.filter((h) => {
    const name = h.name.toLowerCase();
    return !name.startsWith(":") && !DROPPED_HEADERS.has(name);
  });
}

/**
 * A disk cache of responses keyed by URL, shared by every session (and, over HTTP, every client
 * connection) of one server. Entries carry the time they were stored, and a reader says how old
 * an entry it accepts, so sessions with different TTLs share entries. Least recently used entries
 * are evicted past `maxBytes` of bodies, and no entry may take more than a tenth of it. Entries
 * survive restarts: the index is rebuilt from the directory on {@link ResponseCache.open}.
 *
 * Responses from the `strictDomains` (and their subdomains) are stored only under the strict
 * rules of {@link isCacheableResponse}.
 *
 * Writes (and the index updates they make) run one at a time, so concurrent stores of the same
 * URL can't leave the size accounting wrong.
 */
export class ResponseCache {
  readonly #dir: string;
  readonly #maxBytes: number;
  readonly #strictDomains: readonly string[];
  readonly #now: () => number;
  /** Entries by key, least recently used first (a hit moves its entry to the end). */
  readonly #index = new Map<string, IndexEntry>();
  #totalBytes = 0;
  #writes: Promise<void> = Promise.resolve();

  private constructor(dir: string, maxBytes: number, options: ResponseCacheOptions) {
    this.#dir = dir;
    this.#maxBytes = maxBytes;
    this.#strictDomains = options.strictDomains ?? [];
    this.#now = options.now ?? Date.now;
  }

  /** Open (creating if needed) the cache in `dir`, indexing the entries already there. */
  static async open(
    dir: string,
    maxBytes: number,
    options: ResponseCacheOptions = {},
  ): Promise<ResponseCache> {
    await mkdir(dir, { recursive: true });
    const cache = new ResponseCache(dir, maxBytes, options);
    await cache.#load();
    return cache;
  }

  /** The largest body an entry may have. */
  get maxEntryBytes(): number {
    return Math.floor(this.#maxBytes / 10);
  }

  /**
   * Whether the response to a request for `url` may be stored: under the strict rules if its
   * host is in (or under) a strict domain, the relaxed ones otherwise.
   */
  isCacheable(url: string, status: number, headers: readonly HeaderEntry[]): boolean {
    let strict: boolean;
    try {
      strict = matchesDomain(new URL(url).hostname, this.#strictDomains);
    } catch {
      // not a URL we can place: hold it to the strict rules
      strict = true;
    }
    return isCacheableResponse(status, headers, { strict });
  }

  /** Total bytes of the bodies cached. */
  get totalBytes(): number {
    return this.#totalBytes;
  }

  /** The cached response for `url`, if there's one stored no more than `maxAgeMs` ago. */
  async get(url: string, maxAgeMs: number): Promise<CachedResponse | undefined> {
    const key = keyFor(url);
    const entry = this.#index.get(key);
    if (entry === undefined || this.#now() - entry.storedAt > maxAgeMs) {
      return undefined;
    }
    let meta: StoredMeta;
    let body: Buffer;
    try {
      meta = JSON.parse(await readFile(this.#metaPath(key), "utf8")) as StoredMeta;
      body = await readFile(this.#bodyPath(key));
    } catch (error) {
      // a store of the same url may have replaced the entry between the two reads; anything else
      // is a broken entry, so drop it rather than fail on it every time
      if (this.#index.get(key) === entry) {
        await this.#enqueue(() => this.#remove(key));
      }
      throw error;
    }
    if (meta.url !== url || meta.storedAt !== entry.storedAt || this.#index.get(key) !== entry) {
      // a hash collision, or replaced (or evicted) mid-read: a miss either way
      return undefined;
    }
    this.#index.delete(key);
    this.#index.set(key, entry);
    return { status: meta.status, headers: meta.headers, body };
  }

  /** Store `response` for `url`, replacing any entry; bodies over the entry limit are skipped. */
  async put(url: string, response: CachedResponse): Promise<void> {
    if (response.body.length > this.maxEntryBytes) {
      return;
    }
    await this.#enqueue(async () => {
      const key = keyFor(url);
      const meta: StoredMeta = {
        url,
        storedAt: this.#now(),
        status: response.status,
        headers: response.headers,
      };
      // body first, then the meta that makes it an entry, each written whole then renamed in
      await this.#writeAtomically(this.#bodyPath(key), response.body);
      await this.#writeAtomically(this.#metaPath(key), JSON.stringify(meta));
      this.#forget(key);
      this.#index.set(key, { storedAt: meta.storedAt, size: response.body.length });
      this.#totalBytes += response.body.length;
      await this.#evict();
    });
  }

  /** Index the entries on disk, and clear out partial writes and bodies without a meta. */
  async #load(): Promise<void> {
    const names = await readdir(this.#dir);
    const entries: [string, IndexEntry][] = [];
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const key = name.slice(0, -".json".length);
      try {
        const meta = JSON.parse(await readFile(this.#metaPath(key), "utf8")) as StoredMeta;
        const { size } = await stat(this.#bodyPath(key));
        entries.push([key, { storedAt: meta.storedAt, size }]);
      } catch (error) {
        logError(`dropping unreadable entry ${key}`, error);
        await this.#remove(key);
      }
    }
    // oldest first, standing in for least recently used
    entries.sort(([, a], [, b]) => a.storedAt - b.storedAt);
    for (const [key, entry] of entries) {
      this.#index.set(key, entry);
      this.#totalBytes += entry.size;
    }
    for (const name of names) {
      const orphanBody = name.endsWith(".body") && !this.#index.has(name.slice(0, -".body".length));
      if (name.endsWith(".tmp") || orphanBody) {
        await rm(path.join(this.#dir, name), { force: true });
      }
    }
    await this.#evict();
  }

  async #evict(): Promise<void> {
    while (this.#totalBytes > this.#maxBytes) {
      const oldest = this.#index.keys().next();
      if (oldest.done === true) {
        return;
      }
      await this.#remove(oldest.value);
    }
  }

  /** Drop an entry from the index and the disk. */
  async #remove(key: string): Promise<void> {
    this.#forget(key);
    await rm(this.#metaPath(key), { force: true });
    await rm(this.#bodyPath(key), { force: true });
  }

  /** Drop an entry from the index only. */
  #forget(key: string): void {
    const entry = this.#index.get(key);
    if (entry !== undefined) {
      this.#index.delete(key);
      this.#totalBytes -= entry.size;
    }
  }

  async #writeAtomically(target: string, data: string | Buffer): Promise<void> {
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, data);
    await rename(temporary, target);
  }

  /** Run `write` after every write queued before it; a failed write doesn't block later ones. */
  #enqueue(write: () => Promise<void>): Promise<void> {
    const next = this.#writes.then(write);
    this.#writes = next.catch(() => undefined);
    return next;
  }

  #metaPath(key: string): string {
    return path.join(this.#dir, `${key}.json`);
  }

  #bodyPath(key: string): string {
    return path.join(this.#dir, `${key}.body`);
  }
}

function keyFor(url: string): string {
  return createHash("sha256").update(url).digest("hex");
}

/** The slice of a CDP `Fetch.requestPaused` event the interceptor reads. */
export interface PausedRequest {
  requestId: string;
  request: { url: string; method: string; headers: Record<string, string> };
  responseStatusCode?: number;
  responseErrorReason?: string;
  responseHeaders?: HeaderEntry[];
}

/** The CDP `Fetch` commands the interceptor sends, as a seam for testing. */
export interface FetchClient {
  /** Let the request go on to the network, pausing again at its response if asked. */
  continueRequest(requestId: string, interceptResponse: boolean): Promise<void>;
  fulfillRequest(requestId: string, response: CachedResponse): Promise<void>;
  getResponseBody(requestId: string): Promise<Buffer>;
}

/**
 * Handle one paused request. At the request stage, a cacheable request is answered from the
 * cache if it has a response no older than `maxAgeMs`, and otherwise sent on, to pause again at
 * its response. At the response stage, a cacheable response is stored, then let through.
 *
 * Cache failures are logged, never passed to the page: the request goes on to the network.
 */
export async function handlePausedRequest(
  event: PausedRequest,
  client: FetchClient,
  cache: ResponseCache,
  maxAgeMs: number,
): Promise<void> {
  const { requestId, request } = event;
  const atResponse =
    event.responseStatusCode !== undefined || event.responseErrorReason !== undefined;

  if (!atResponse) {
    if (!isCacheableRequest(request.method, request.headers)) {
      await client.continueRequest(requestId, false);
      return;
    }
    let hit: CachedResponse | undefined;
    try {
      hit = await cache.get(request.url, maxAgeMs);
    } catch (error) {
      logError(`reading ${request.url}`, error);
    }
    if (hit !== undefined) {
      await client.fulfillRequest(requestId, hit);
    } else {
      await client.continueRequest(requestId, true);
    }
    return;
  }

  const status = event.responseStatusCode;
  const headers = event.responseHeaders ?? [];
  // skip a body that's declared too big before fetching it over CDP
  const length = Number(headerValue(headers, "content-length"));
  const tooBig = Number.isFinite(length) && length > cache.maxEntryBytes;
  if (status !== undefined && !tooBig && cache.isCacheable(request.url, status, headers)) {
    try {
      const body = await client.getResponseBody(requestId);
      await cache.put(request.url, { status, headers: replayHeaders(headers), body });
    } catch (error) {
      logError(`storing ${request.url}`, error);
    }
  }
  await client.continueRequest(requestId, false);
}

function cdpFetchClient(cdp: CDPSession): FetchClient {
  return {
    async continueRequest(requestId, interceptResponse) {
      await cdp.send(
        "Fetch.continueRequest",
        interceptResponse ? { requestId, interceptResponse: true } : { requestId },
      );
    },
    async fulfillRequest(requestId, response) {
      await cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: response.status,
        responseHeaders: response.headers,
        body: response.body.toString("base64"),
      });
    },
    async getResponseBody(requestId) {
      const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
      return Buffer.from(body, base64Encoded ? "base64" : "utf8");
    },
  };
}

/**
 * Serve a page's requests through the cache, over a CDP session of its own. Unlike Playwright's
 * `route()`, this leaves the browser's own HTTP cache on, and touches only this page, not every
 * page in its context. Requests from the page's out-of-process iframes and its workers aren't
 * seen, so they're never cached.
 */
export async function attachResponseCache(
  context: BrowserContext,
  page: Page,
  cache: ResponseCache,
  maxAgeMs: number,
): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const client = cdpFetchClient(cdp);
  cdp.on("Fetch.requestPaused", (event) => {
    handlePausedRequest(event, client, cache, maxAgeMs).catch((error: unknown) => {
      // usually the page closing or navigating away with the request paused
      logError(`resuming ${event.request.url}`, error);
    });
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}
