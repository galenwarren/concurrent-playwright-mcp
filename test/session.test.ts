import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { BrowserSession } from "../src/session";
import { ElementRefError, TabLimitError, TabOutOfRangeError } from "../src/errors";

/**
 * Minimal fakes for the slice of Playwright {@link BrowserContext}/Page that
 * {@link BrowserSession} touches, with a tiny event emitter so tests can drive
 * console/response/dialog/page events. Cast to the real types at the boundary.
 */
type Handler = (arg: unknown) => void;

class FakePage {
  closed = false;
  goBackResult: unknown = null;
  /** How many elements an `aria-ref=` locator resolves to (0 = stale ref). */
  locatorCount = 1;
  readonly #listeners = new Map<string, Handler[]>();

  on(event: string, handler: Handler): void {
    const existing = this.#listeners.get(event) ?? [];
    existing.push(handler);
    this.#listeners.set(event, existing);
  }

  emit(event: string, arg: unknown): void {
    for (const handler of this.#listeners.get(event) ?? []) {
      handler(arg);
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  async goBack(): Promise<unknown> {
    return this.goBackResult;
  }
  url(): string {
    return "about:blank";
  }
  async title(): Promise<string> {
    return "title";
  }
  async bringToFront(): Promise<void> {
    /* no-op */
  }
  locator(): unknown {
    const noop = (): Promise<void> => Promise.resolve();
    return {
      count: (): Promise<number> => Promise.resolve(this.locatorCount),
      click: noop,
      fill: noop,
      hover: noop,
      selectOption: (): Promise<string[]> => Promise.resolve([]),
      setInputFiles: noop,
      dragTo: noop,
    };
  }
}

const FAKE_TARGET_INFO = {
  targetId: "fake-target-id",
  type: "page",
  title: "Example",
  url: "https://example.com/",
  attached: true,
  browserContextId: "fake-context-id",
};

class FakeCDPSession {
  detached = false;

  async send(method: string): Promise<unknown> {
    if (method === "Target.getTargetInfo") {
      return { targetInfo: FAKE_TARGET_INFO };
    }
    throw new Error(`unexpected CDP method '${method}'`);
  }

  async detach(): Promise<void> {
    this.detached = true;
  }
}

class FakeContext {
  readonly pagesList: FakePage[] = [];
  readonly #pageListeners: ((page: FakePage) => void)[] = [];
  lastCDPSession: FakeCDPSession | null = null;
  closed = false;

  on(event: string, handler: (page: FakePage) => void): void {
    if (event === "page") {
      this.#pageListeners.push(handler);
    }
  }

  async newPage(): Promise<FakePage> {
    const page = new FakePage();
    this.pagesList.push(page);
    for (const listener of this.#pageListeners) {
      listener(page);
    }
    return page;
  }

  pages(): FakePage[] {
    return this.pagesList;
  }

  async newCDPSession(): Promise<FakeCDPSession> {
    this.lastCDPSession = new FakeCDPSession();
    return this.lastCDPSession;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function makeSession(options?: { maxTabs?: number; maxCaptureEntries?: number }): {
  session: BrowserSession;
  context: FakeContext;
} {
  const context = new FakeContext();
  const session = new BrowserSession(context as unknown as BrowserContext, options);
  return { session, context };
}

const consoleMsg = (type: string, text: string): unknown => ({
  type: () => type,
  text: () => text,
});

const response = (url: string): unknown => ({
  url: () => url,
  request: () => ({ method: () => "GET" }),
  status: () => 200,
});

describe("BrowserSession page lifecycle", () => {
  it("reuses the active page, and recreates it after it closes", async () => {
    const { session, context } = makeSession();
    const first = await session.page();
    expect(await session.page()).toBe(first);

    await first.close();
    const second = await session.page();
    expect(second).not.toBe(first);
    expect(context.pagesList).toHaveLength(2);
  });
});

describe("BrowserSession capture", () => {
  it("captures console messages and filters to errors", async () => {
    const { session, context } = makeSession();
    await session.page();
    const page = context.pagesList[0];
    page?.emit("console", consoleMsg("log", "hello"));
    page?.emit("console", consoleMsg("error", "boom"));

    expect(session.consoleMessages(false)).toHaveLength(2);
    const errorsOnly = session.consoleMessages(true);
    expect(errorsOnly).toHaveLength(1);
    expect(errorsOnly[0]?.text).toBe("boom");
  });

  it("caps capture buffers at maxCaptureEntries (drop-oldest)", async () => {
    const { session, context } = makeSession({ maxCaptureEntries: 3 });
    await session.page();
    const page = context.pagesList[0];
    for (let i = 0; i < 5; i++) {
      page?.emit("console", consoleMsg("log", `m${String(i)}`));
    }
    const texts = session.consoleMessages(false).map((m) => m.text);
    expect(texts).toEqual(["m2", "m3", "m4"]);
  });

  it("attaches capture to tabs opened later (not just the first page)", async () => {
    const { session, context } = makeSession();
    await session.newTab();
    const tab = context.pagesList[0];
    tab?.emit("response", response("https://example.com/api"));
    expect(session.networkResponses().map((r) => r.url)).toContain("https://example.com/api");
  });
});

describe("BrowserSession tabs", () => {
  it("opens tabs up to the cap, then throws TabLimitError", async () => {
    const { session } = makeSession({ maxTabs: 2 });
    expect(await session.newTab()).toBe(0);
    expect(await session.newTab()).toBe(1);
    await expect(session.newTab()).rejects.toBeInstanceOf(TabLimitError);
  });

  it("throws TabOutOfRangeError for an unknown tab index", async () => {
    const { session } = makeSession();
    await session.page();
    await expect(session.closeTab(5)).rejects.toBeInstanceOf(TabOutOfRangeError);
  });
});

describe("BrowserSession page ownership", () => {
  it("tracks popups opened by its pages as tabs, with capture attached", async () => {
    const { session } = makeSession();
    const opener = (await session.page()) as unknown as FakePage;
    const popup = new FakePage();
    opener.emit("popup", popup);

    expect(await session.listTabs()).toHaveLength(2);
    popup.emit("console", consoleMsg("log", "from popup"));
    expect(session.consoleMessages(false).map((m) => m.text)).toContain("from popup");
  });

  it("drops closed pages from its tabs", async () => {
    const { session } = makeSession();
    await session.newTab();
    await session.newTab();
    await session.closeTab(0);
    expect(await session.listTabs()).toHaveLength(1);
  });

  it("closes its own context when it owns it (the default)", async () => {
    const { session, context } = makeSession();
    await session.page();
    await session.close();
    expect(context.closed).toBe(true);
  });
});

/**
 * A session sharing a context it doesn't own (e.g. the browser's persistent
 * default context), which other sessions and pre-existing pages also live in.
 */
function makeSharedSession(options?: { maxTabs?: number }): {
  session: BrowserSession;
  context: FakeContext;
  opened: FakePage[];
  foreign: FakePage;
} {
  const context = new FakeContext();
  const foreign = new FakePage();
  context.pagesList.push(foreign);
  const opened: FakePage[] = [];
  const session = new BrowserSession(context as unknown as BrowserContext, {
    ...options,
    ownsContext: false,
    openPage: async () => {
      const page = new FakePage();
      context.pagesList.push(page);
      opened.push(page);
      return page as unknown as Page;
    },
  });
  return { session, context, opened, foreign };
}

describe("BrowserSession in a shared context", () => {
  it("opens its pages with the injected opener, not context.newPage", async () => {
    const { session, opened } = makeSharedSession();
    const first = await session.page();
    await session.newTab();
    expect(opened).toHaveLength(2);
    expect(first).toBe(opened[0]);
  });

  it("lists, counts, and indexes only its own pages", async () => {
    const { session, foreign } = makeSharedSession({ maxTabs: 2 });
    expect(await session.newTab()).toBe(0);
    expect(await session.newTab()).toBe(1);
    // the foreign page doesn't count toward the cap or show up as a tab
    await expect(session.newTab()).rejects.toBeInstanceOf(TabLimitError);
    expect(await session.listTabs()).toHaveLength(2);
    await session.closeTab(0);
    expect(foreign.closed).toBe(false);
  });

  it("captures only its own pages", async () => {
    const { session, opened, foreign } = makeSharedSession();
    await session.page();
    foreign.emit("console", consoleMsg("log", "not mine"));
    opened[0]?.emit("console", consoleMsg("log", "mine"));
    expect(session.consoleMessages(false).map((m) => m.text)).toEqual(["mine"]);
  });

  it("closes only its own pages, leaving the context and foreign pages open", async () => {
    const { session, context, opened, foreign } = makeSharedSession();
    await session.page();
    await session.newTab();
    await session.close();
    expect(opened.every((p) => p.closed)).toBe(true);
    expect(foreign.closed).toBe(false);
    expect(context.closed).toBe(false);
  });
});

describe("BrowserSession dialogs", () => {
  it("auto-dismisses by default, applies a one-shot decision, then resumes auto-dismiss", async () => {
    const { session, context } = makeSession();
    await session.page();
    const page = context.pagesList[0];

    const d1 = { accept: vi.fn(async () => undefined), dismiss: vi.fn(async () => undefined) };
    page?.emit("dialog", d1);
    expect(d1.dismiss).toHaveBeenCalledTimes(1);
    expect(d1.accept).not.toHaveBeenCalled();

    await session.handleDialog(true, "yes");
    const d2 = { accept: vi.fn(async () => undefined), dismiss: vi.fn(async () => undefined) };
    page?.emit("dialog", d2);
    expect(d2.accept).toHaveBeenCalledWith("yes");

    const d3 = { accept: vi.fn(async () => undefined), dismiss: vi.fn(async () => undefined) };
    page?.emit("dialog", d3);
    expect(d3.dismiss).toHaveBeenCalledTimes(1);
  });
});

describe("BrowserSession navigation", () => {
  it("navigateBack reports whether it actually moved", async () => {
    const { session, context } = makeSession();
    await session.page();
    expect(await session.navigateBack()).toBe(false);

    const page = context.pagesList[0];
    if (page) {
      page.goBackResult = { ok: true };
    }
    expect(await session.navigateBack()).toBe(true);
  });
});

describe("BrowserSession CDP target info", () => {
  it("returns the full CDP target info for the active page, and detaches the session", async () => {
    const { session, context } = makeSession();
    await session.page();

    const targetInfo = await session.cdpTargetInfo();

    expect(targetInfo).toEqual(FAKE_TARGET_INFO);
    expect(context.lastCDPSession?.detached).toBe(true);
  });

  it("creates the active page on first use, same as other tools", async () => {
    const { session, context } = makeSession();
    const targetInfo = await session.cdpTargetInfo();
    expect(targetInfo.targetId).toBe("fake-target-id");
    expect(context.pagesList).toHaveLength(1);
  });
});

describe("BrowserSession ref targeting", () => {
  it("acts on a ref that resolves", async () => {
    const { session, context } = makeSession();
    await session.page();
    const page = context.pagesList[0];
    if (page) {
      page.locatorCount = 1;
    }
    await expect(session.click({ ref: "e1", element: "OK" })).resolves.toBeUndefined();
  });

  it("throws ElementRefError (fast) when a ref resolves to nothing", async () => {
    const { session, context } = makeSession();
    await session.page();
    const page = context.pagesList[0];
    if (page) {
      page.locatorCount = 0;
    }
    await expect(session.click({ ref: "e404", element: "ghost" })).rejects.toBeInstanceOf(
      ElementRefError,
    );
  });

  it("drag blames the stale ref", async () => {
    const { session, context } = makeSession();
    await session.page();
    const page = context.pagesList[0];
    if (page) {
      page.locatorCount = 0;
    }
    await expect(
      session.drag({ ref: "eSrc", element: "source" }, { ref: "eDst", element: "dest" }),
    ).rejects.toBeInstanceOf(ElementRefError);
  });
});
