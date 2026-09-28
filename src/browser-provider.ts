import type { Browser, BrowserContext } from "playwright";

/**
 * Launches and returns a browser. Injected into {@link BrowserProvider} so the
 * lifecycle/isolation logic can be exercised with a fake browser in unit tests,
 * while production wires in a real Playwright launcher.
 */
export type BrowserLauncher = () => Promise<Browser>;

/**
 * Owns a single shared browser process: launched lazily on first use, memoized,
 * and relaunched transparently if it disconnects. One provider can back many
 * {@link import("./session-manager").SessionManager}s (e.g. one per HTTP client)
 * so they share a single Chromium while keeping isolated session namespaces.
 */
export class BrowserProvider {
  readonly #launch: BrowserLauncher;
  #browser: Browser | null = null;
  /**
   * The browser's persistent default context, recorded when it's launched: a
   * browser connected to over CDP starts with exactly one (its profile), a
   * launched one with none. Recorded up front because later, `contexts()` also
   * lists contexts created with `newContext()`, and nothing in Playwright's
   * public API tells them apart.
   */
  #defaultContext: BrowserContext | null = null;
  #launchInFlight: Promise<Browser> | null = null;

  constructor(launch: BrowserLauncher) {
    this.#launch = launch;
  }

  /** The shared browser, launched (or relaunched after a disconnect) as needed. */
  async acquire(): Promise<Browser> {
    if (this.#browser !== null && this.#browser.isConnected()) {
      return this.#browser;
    }
    // Memoize an in-flight launch so concurrent callers share one browser.
    if (this.#launchInFlight === null) {
      // Record the default context as part of the launch itself, so it's set
      // before any caller (concurrent ones included) can create a context.
      this.#launchInFlight = this.#launch().then((browser) => {
        this.#defaultContext = browser.contexts()[0] ?? null;
        return browser;
      });
      try {
        this.#browser = await this.#launchInFlight;
      } finally {
        this.#launchInFlight = null;
      }
      return this.#browser;
    }
    return this.#launchInFlight;
  }

  /**
   * The shared browser's persistent default context (acquiring the browser if
   * needed), or null if it has none, i.e. it was launched rather than connected
   * to over CDP.
   */
  async defaultContext(): Promise<BrowserContext | null> {
    await this.acquire();
    return this.#defaultContext;
  }

  /** Close the shared browser if one is open. Safe to call more than once. */
  async close(): Promise<void> {
    // Await any launch still in flight so a browser started concurrently with
    // shutdown is not orphaned.
    const inFlight = this.#launchInFlight;
    if (inFlight !== null) {
      try {
        await inFlight;
      } catch {
        // A failed launch has nothing to close.
      }
    }
    const browser = this.#browser;
    this.#browser = null;
    this.#defaultContext = null;
    if (browser !== null) {
      await browser.close();
    }
  }
}
