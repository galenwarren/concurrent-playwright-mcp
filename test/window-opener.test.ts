import { describe, expect, it } from "vitest";
import type { Browser, BrowserContext } from "playwright";
import { openWindowPage } from "../src/window-opener";

/**
 * Fakes for the slice of Playwright that {@link openWindowPage} touches: a
 * browser-level CDP session that creates targets, and a context that announces
 * pages (via its "page" event) and reports each page's target id.
 */
class FakePage {
  constructor(readonly targetId: string) {}
}

type PageListener = (page: FakePage) => void;

class FakeContext {
  readonly #listeners = new Set<PageListener>();
  readonly detachedPageSessions: string[] = [];

  on(event: string, listener: PageListener): void {
    if (event === "page") {
      this.#listeners.add(listener);
    }
  }
  off(event: string, listener: PageListener): void {
    if (event === "page") {
      this.#listeners.delete(listener);
    }
  }
  get listenerCount(): number {
    return this.#listeners.size;
  }
  announce(page: FakePage): void {
    for (const listener of this.#listeners) {
      listener(page);
    }
  }
  async newCDPSession(page: FakePage): Promise<unknown> {
    return {
      send: async (method: string) => {
        expect(method).toBe("Target.getTargetInfo");
        return { targetInfo: { targetId: page.targetId } };
      },
      detach: async () => {
        this.detachedPageSessions.push(page.targetId);
      },
    };
  }
}

interface CreateTargetParams {
  url: string;
  newWindow: boolean;
}

class FakeBrowser {
  readonly createTargetCalls: CreateTargetParams[] = [];
  readonly closedTargets: string[] = [];
  detached = false;
  /** What happens when a target is created; set per test. */
  onCreateTarget: (targetId: string) => void = () => undefined;

  async newBrowserCDPSession(): Promise<unknown> {
    return {
      send: async (method: string, params: unknown) => {
        if (method === "Target.createTarget") {
          this.createTargetCalls.push(params as CreateTargetParams);
          const targetId = `target-${String(this.createTargetCalls.length)}`;
          this.onCreateTarget(targetId);
          return { targetId };
        }
        if (method === "Target.closeTarget") {
          this.closedTargets.push((params as { targetId: string }).targetId);
          return { success: true };
        }
        throw new Error(`unexpected CDP method '${method}'`);
      },
      detach: async () => {
        this.detached = true;
      },
    };
  }
}

function setup(): { browser: FakeBrowser; context: FakeContext } {
  return { browser: new FakeBrowser(), context: new FakeContext() };
}

const open = (browser: FakeBrowser, context: FakeContext, timeoutMs?: number): Promise<unknown> =>
  openWindowPage(browser as unknown as Browser, context as unknown as BrowserContext, timeoutMs);

describe("openWindowPage", () => {
  it("asks for a blank page in a new window", async () => {
    const { browser, context } = setup();
    browser.onCreateTarget = (targetId) => {
      setTimeout(() => {
        context.announce(new FakePage(targetId));
      }, 0);
    };
    await open(browser, context);
    expect(browser.createTargetCalls).toEqual([{ url: "about:blank", newWindow: true }]);
  });

  it("resolves with the page for its own target, skipping pages other sessions open meanwhile", async () => {
    const { browser, context } = setup();
    const mine = { page: null as FakePage | null };
    browser.onCreateTarget = (targetId) => {
      setTimeout(() => {
        context.announce(new FakePage("someone-elses-target"));
        mine.page = new FakePage(targetId);
        context.announce(mine.page);
      }, 0);
    };
    const page = await open(browser, context);
    expect(page).toBe(mine.page);
  });

  it("finds a page announced before Target.createTarget returns", async () => {
    const { browser, context } = setup();
    const mine = { page: null as FakePage | null };
    browser.onCreateTarget = (targetId) => {
      mine.page = new FakePage(targetId);
      context.announce(mine.page);
    };
    expect(await open(browser, context)).toBe(mine.page);
  });

  it("cleans up: stops listening and detaches every CDP session", async () => {
    const { browser, context } = setup();
    browser.onCreateTarget = (targetId) => {
      setTimeout(() => {
        context.announce(new FakePage("other"));
        context.announce(new FakePage(targetId));
      }, 0);
    };
    await open(browser, context);
    expect(context.listenerCount).toBe(0);
    expect(browser.detached).toBe(true);
    expect(context.detachedPageSessions).toEqual(["other", "target-1"]);
  });

  it("times out if the page never shows up, closing the orphaned target", async () => {
    const { browser, context } = setup();
    await expect(open(browser, context, 20)).rejects.toThrow(/did not appear/);
    expect(browser.closedTargets).toEqual(["target-1"]);
    expect(context.listenerCount).toBe(0);
    expect(browser.detached).toBe(true);
  });
});
