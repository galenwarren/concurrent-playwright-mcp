import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { BrowserProvider } from "./browser-provider";
import { attachResponseCache, type ResponseCache } from "./response-cache";
import {
  BrowserSession,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_MAX_CAPTURE_ENTRIES,
  DEFAULT_MAX_TABS,
} from "./session";
import {
  DuplicateSessionError,
  PersistentContextUnavailableError,
  ResponseCacheUnavailableError,
  SessionLimitError,
  SessionNotFoundError,
} from "./errors";
import { openWindowPage } from "./window-opener";

export interface Viewport {
  width: number;
  height: number;
}

/**
 * How to create a session: isolated (the default), in a fresh context of its
 * own, or persistent, in the browser's persistent default context. Viewport and
 * storage-state seeding are context options, so they only apply to isolated
 * sessions: a persistent session's state is the browser profile, and its pages
 * keep their real window size.
 */
export type CreateSessionOptions = IsolatedSessionOptions | PersistentSessionOptions;

/** Options for either kind of session. */
export interface CommonSessionOptions {
  /**
   * Serve the session's pages through the server's response cache: requests are answered with
   * cached responses up to this old, and cacheable responses are stored. Unset: no caching.
   * Requires a {@link SessionManagerOptions.responseCache}.
   */
  cacheTtlMs?: number;
}

export interface IsolatedSessionOptions extends CommonSessionOptions {
  persistent?: false;
  viewport?: Viewport;
  /** Path to a Playwright storageState JSON to seed cookies/localStorage from. */
  storageStatePath?: string;
}

/**
 * A session in the browser's persistent default context (the profile of a
 * browser connected to over CDP). Persistent sessions share its cookies and
 * storage — with each other and with anyone using the browser directly — and
 * whatever they change persists in the profile. Each of their pages opens in its
 * own window, so none is ever a hidden background tab.
 */
export interface PersistentSessionOptions extends CommonSessionOptions {
  persistent: true;
}

export interface SessionManagerOptions {
  /** Hard cap on live sessions; creating past it throws. Default 50. */
  maxSessions?: number;
  /**
   * Evict a session after this many ms with no access. 0 (default) disables
   * idle eviction. Eviction runs when {@link SessionManager.sweepIdle} is
   * called, either manually or by the interval from {@link startIdleSweeper}.
   */
  idleTimeoutMs?: number;
  /** Hard cap on tabs per session; opening past it throws. Default 20. */
  maxTabs?: number;
  /** Max console/network entries retained per session (ring buffer). Default 1000. */
  maxCaptureEntries?: number;
  /** Per-action timeout (ms) for element interactions. Default 15000. */
  actionTimeoutMs?: number;
  /**
   * Viewport for sessions created without one. `null` disables viewport
   * emulation, so pages see the real OS window and screen (headful). Default
   * {@link DEFAULT_VIEWPORT}.
   */
  defaultViewport?: Viewport | null;
  /**
   * The response cache sessions created with `cacheTtlMs` use. Shared, so one cache can back
   * many managers. Unset: creating a session with `cacheTtlMs` throws.
   */
  responseCache?: ResponseCache;
  /** Clock, injectable for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

export const DEFAULT_VIEWPORT: Viewport = { width: 1440, height: 900 };
export const DEFAULT_MAX_SESSIONS = 50;
// Re-exported from session.ts (the single source of truth) for config/back-compat.
export { DEFAULT_MAX_TABS, DEFAULT_MAX_CAPTURE_ENTRIES, DEFAULT_ACTION_TIMEOUT_MS };

interface SessionRecord {
  session: BrowserSession;
  lastUsed: number;
}

/**
 * Owns a set of isolated {@link BrowserSession}s keyed by id, over a shared
 * {@link BrowserProvider}. Each session gets its own
 * {@link import("playwright").BrowserContext}, so cookies, storage, and capture
 * buffers never cross between sessions — the difference from the stock Playwright
 * MCP server, which multiplexes everything through a single shared context.
 *
 * A session cap and optional idle eviction keep a long-running server from
 * leaking contexts. The browser itself is owned by the provider, so one provider
 * can back many managers (e.g. one per HTTP client) sharing a single Chromium.
 */
export class SessionManager {
  readonly #provider: BrowserProvider;
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #maxSessions: number;
  readonly #idleTimeoutMs: number;
  readonly #maxTabs: number;
  readonly #maxCaptureEntries: number;
  readonly #actionTimeoutMs: number;
  readonly #defaultViewport: Viewport | null;
  readonly #responseCache: ResponseCache | undefined;
  readonly #now: () => number;
  #sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(provider: BrowserProvider, options: SessionManagerOptions = {}) {
    this.#provider = provider;
    this.#maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 0;
    this.#maxTabs = options.maxTabs ?? DEFAULT_MAX_TABS;
    this.#maxCaptureEntries = options.maxCaptureEntries ?? DEFAULT_MAX_CAPTURE_ENTRIES;
    this.#actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    this.#defaultViewport =
      options.defaultViewport === undefined ? DEFAULT_VIEWPORT : options.defaultViewport;
    this.#responseCache = options.responseCache;
    this.#now = options.now ?? Date.now;
  }

  /** Number of live sessions. */
  get size(): number {
    return this.#sessions.size;
  }

  /** Viewport applied to sessions created without one; `null` = no emulation. */
  get defaultViewport(): Viewport | null {
    return this.#defaultViewport;
  }

  has(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  /** Ids of all live sessions, in creation order. */
  ids(): string[] {
    return [...this.#sessions.keys()];
  }

  /**
   * Create a new session, isolated unless `options.persistent` is set. Throws
   * {@link DuplicateSessionError} if the id is in use, {@link SessionLimitError}
   * if the cap is reached, or {@link PersistentContextUnavailableError} if a
   * persistent session is requested of a browser that has no default context.
   */
  async createSession(
    sessionId: string,
    options: CreateSessionOptions = {},
  ): Promise<BrowserSession> {
    if (this.#sessions.has(sessionId)) {
      throw new DuplicateSessionError(sessionId);
    }
    if (this.#sessions.size >= this.#maxSessions) {
      throw new SessionLimitError(this.#maxSessions);
    }
    if (options.cacheTtlMs !== undefined && this.#responseCache === undefined) {
      throw new ResponseCacheUnavailableError();
    }
    const browser = await this.#provider.acquire();
    const session =
      options.persistent === true
        ? await this.#persistentSession(browser, options)
        : await this.#isolatedSession(browser, options);
    this.#sessions.set(sessionId, { session, lastUsed: this.#now() });
    return session;
  }

  /** A session in a fresh context of its own, closed along with the session. */
  async #isolatedSession(
    browser: Browser,
    options: IsolatedSessionOptions,
  ): Promise<BrowserSession> {
    const contextOptions: BrowserContextOptions = {
      viewport: options.viewport ?? this.#defaultViewport,
    };
    if (options.storageStatePath !== undefined) {
      contextOptions.storageState = options.storageStatePath;
    }
    const context = await browser.newContext(contextOptions);
    return new BrowserSession(context, {
      ...this.#sessionOptions(),
      ...this.#cacheSetup(context, options),
    });
  }

  /**
   * A session in the browser's persistent default context, which it shares and
   * so never closes; each of its pages opens in a window of its own.
   */
  async #persistentSession(
    browser: Browser,
    options: PersistentSessionOptions,
  ): Promise<BrowserSession> {
    const context = await this.#provider.defaultContext();
    if (context === null) {
      throw new PersistentContextUnavailableError();
    }
    return new BrowserSession(context, {
      ...this.#sessionOptions(),
      ...this.#cacheSetup(context, options),
      ownsContext: false,
      openPage: () => openWindowPage(browser, context),
    });
  }

  /** The page setup that serves a session's pages through the cache, if it asked for that. */
  #cacheSetup(
    context: BrowserContext,
    options: CommonSessionOptions,
  ): { setupPage?: (page: Page) => Promise<void> } {
    const cache = this.#responseCache;
    const ttlMs = options.cacheTtlMs;
    if (cache === undefined || ttlMs === undefined) {
      return {};
    }
    return { setupPage: (page) => attachResponseCache(context, page, cache, ttlMs) };
  }

  #sessionOptions(): { maxTabs: number; maxCaptureEntries: number; actionTimeoutMs: number } {
    return {
      maxTabs: this.#maxTabs,
      maxCaptureEntries: this.#maxCaptureEntries,
      actionTimeoutMs: this.#actionTimeoutMs,
    };
  }

  /**
   * Get an existing session and mark it freshly used (so idle eviction does not
   * reclaim a session under active use). Throws {@link SessionNotFoundError}.
   */
  get(sessionId: string): BrowserSession {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) {
      throw new SessionNotFoundError(sessionId);
    }
    record.lastUsed = this.#now();
    return record.session;
  }

  /** Close one session and forget it. Throws if the id is unknown. */
  async closeSession(sessionId: string): Promise<void> {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) {
      throw new SessionNotFoundError(sessionId);
    }
    this.#sessions.delete(sessionId);
    await record.session.close();
  }

  /**
   * Evict sessions untouched for longer than the configured idle timeout.
   * Pure with respect to the injected clock, so it can be tested without timers.
   * Returns the ids that were evicted. A no-op when idle eviction is disabled.
   */
  async sweepIdle(): Promise<string[]> {
    if (this.#idleTimeoutMs <= 0) {
      return [];
    }
    const cutoff = this.#now() - this.#idleTimeoutMs;
    const stale = [...this.#sessions.entries()]
      .filter(([, record]) => record.lastUsed < cutoff)
      .map(([id]) => id);
    await Promise.all(stale.map((id) => this.closeSession(id)));
    return stale;
  }

  /** Start an interval that evicts idle sessions. No-op if eviction is disabled. */
  startIdleSweeper(intervalMs = 30_000): void {
    if (this.#idleTimeoutMs <= 0 || this.#sweepTimer !== null) {
      return;
    }
    this.#sweepTimer = setInterval(() => {
      void this.sweepIdle();
    }, intervalMs);
    // Don't let the sweeper keep the process alive on its own.
    this.#sweepTimer.unref();
  }

  stopIdleSweeper(): void {
    if (this.#sweepTimer !== null) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
  }

  /**
   * Close every session this manager owns. Does not close the shared browser —
   * that belongs to the {@link BrowserProvider}, which may back other managers.
   * Safe to call more than once.
   */
  async closeAll(): Promise<void> {
    this.stopIdleSweeper();
    const records = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(records.map((record) => record.session.close()));
  }
}
