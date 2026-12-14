import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BrowserProvider } from "../src/browser-provider";
import { PersistentContextUnavailableError } from "../src/errors";
import { chromiumLauncher } from "../src/playwright-launcher";
import { SessionManager } from "../src/session-manager";

/**
 * Real-browser tests. Skipped unless RUN_INTEGRATION=1 and Chromium is
 * installed (`npm run setup:browser`). They prove the headline guarantee with
 * an actual browser: two sessions on the *same origin* still have fully
 * isolated storage — plus the ref-targeting and image-screenshot paths.
 */
const enabled = process.env.RUN_INTEGRATION === "1";

const PAGE = `<!doctype html><html><head><title>iso</title></head><body>
<button id="go" onclick="window.__clicked = true">Go</button>
ok</body></html>`;

describe.skipIf(!enabled)("real-browser session isolation", () => {
  let httpServer: Server;
  let baseUrl: string;
  let provider: BrowserProvider;
  let manager: SessionManager;

  beforeAll(async () => {
    httpServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    const address = httpServer.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    baseUrl = `http://127.0.0.1:${String(port)}/`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => {
        resolve();
      });
    });
  });

  afterEach(async () => {
    await manager.closeAll();
    await provider.close();
  });

  function newManager(options?: { maxSessions?: number }): SessionManager {
    provider = new BrowserProvider(chromiumLauncher({ headless: true }));
    manager = new SessionManager(provider, options);
    return manager;
  }

  it("keeps localStorage isolated between concurrent same-origin sessions", async () => {
    newManager();
    await Promise.all([manager.createSession("a"), manager.createSession("b")]);

    const a = manager.get("a");
    const b = manager.get("b");
    await Promise.all([a.navigate(baseUrl), b.navigate(baseUrl)]);

    await a.evaluate("localStorage.setItem('who', 'session-a')");

    const aValue = await a.evaluate("localStorage.getItem('who')");
    const bValue = await b.evaluate("localStorage.getItem('who')");

    expect(aValue).toBe("session-a");
    // The whole point: b shares the origin but not the storage partition.
    expect(bValue).toBeNull();
  });

  it("keeps storage isolated across N concurrent sessions with zero collisions", async () => {
    const sessionCount = 10;
    newManager({ maxSessions: sessionCount + 1 });
    const ids = Array.from({ length: sessionCount }, (_, i) => `session-${String(i)}`);

    await Promise.all(
      ids.map(async (id) => {
        const session = await manager.createSession(id);
        await session.navigate(baseUrl);
        await session.evaluate(`localStorage.setItem('owner', ${JSON.stringify(id)})`);
      }),
    );

    let collisions = 0;
    for (const id of ids) {
      const owner = await manager.get(id).evaluate("localStorage.getItem('owner')");
      if (owner !== id) {
        collisions += 1;
      }
    }
    // The headline guarantee: every session reads back its own value.
    expect(collisions).toBe(0);
  });

  it("targets an element by ref from a snapshot and clicks it", async () => {
    newManager();
    const session = await manager.createSession("ref");
    await session.navigate(baseUrl);

    const snapshot = await session.snapshot();
    const ref = /button[^\n]*\[ref=(e\d+)\]/.exec(snapshot)?.[1];
    expect(ref, `no button ref in snapshot:\n${snapshot}`).toBeDefined();

    await session.click({ ref: ref ?? "", element: "Go button" });
    expect(await session.evaluate("window.__clicked === true")).toBe(true);
  });

  it("calls a script written as a function and returns its result", async () => {
    newManager();
    const session = await manager.createSession("fn");
    await session.navigate(baseUrl);

    expect(await session.evaluate("() => 1 + 1")).toBe(2);
    expect(await session.evaluate("async () => document.title")).toBe("iso");
    expect(
      await session.evaluate(
        "async () => {\n  const r = await fetch(location.href);\n  return r.status;\n}",
      ),
    ).toBe(200);
    // Expressions, IIFEs and statements work as they always did.
    expect(await session.evaluate("document.title")).toBe("iso");
    expect(await session.evaluate("(async () => document.title)()")).toBe("iso");
    expect(await session.evaluate("const t = document.title; t")).toBe("iso");
  });

  it("returns screenshot bytes as a PNG", async () => {
    newManager();
    const session = await manager.createSession("shot");
    await session.navigate(baseUrl);

    const png = await session.screenshot(false);
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(0, 8)).toEqual(pngSignature);
  });

  it("captures console output per session", async () => {
    newManager();
    const session = await manager.createSession("c");
    await session.navigate(baseUrl);
    await session.evaluate("console.log('hello from page')");

    // Poll instead of a fixed sleep: the console event arrives asynchronously.
    await expect
      .poll(() => session.consoleMessages(false).some((m) => m.text.includes("hello from page")), {
        timeout: 5_000,
      })
      .toBe(true);
  });
});

/** A free local TCP port, for the CDP endpoint of a browser we launch. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      srv.close(() => {
        resolve(port);
      });
    });
  });
}

/**
 * Persistent sessions need a browser *connected to* over CDP, which (unlike a
 * launched one) has a persistent default context. So these tests launch a
 * Chromium with a debugging port, then connect to it the way production does.
 */
describe.skipIf(!enabled)("real-browser persistent sessions (connected over CDP)", () => {
  let httpServer: Server;
  let baseUrl: string;
  let chrome: Browser;
  let provider: BrowserProvider;
  let manager: SessionManager;

  beforeAll(async () => {
    httpServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    const address = httpServer.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    baseUrl = `http://127.0.0.1:${String(port)}/`;

    const cdpPort = await freePort();
    // full Chromium's headless mode (not headless shell), which has real windows
    chrome = await chromium.launch({
      channel: "chromium",
      args: [`--remote-debugging-port=${String(cdpPort)}`],
    });
    provider = new BrowserProvider(() =>
      chromium.connectOverCDP(`http://127.0.0.1:${String(cdpPort)}`),
    );
    manager = new SessionManager(provider, { defaultViewport: null });
  });

  afterEach(async () => {
    await manager.closeAll();
  });

  afterAll(async () => {
    await provider.close();
    await chrome.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => {
        resolve();
      });
    });
  });

  it("share the profile's storage with each other, but not with isolated sessions", async () => {
    const [p1, p2, iso] = await Promise.all([
      manager.createSession("p1", { persistent: true }),
      manager.createSession("p2", { persistent: true }),
      manager.createSession("iso"),
    ]);
    await Promise.all([p1.navigate(baseUrl), p2.navigate(baseUrl), iso.navigate(baseUrl)]);

    await p1.evaluate("localStorage.setItem('who', 'p1')");

    expect(await p2.evaluate("localStorage.getItem('who')")).toBe("p1");
    expect(await iso.evaluate("localStorage.getItem('who')")).toBeNull();
  });

  it("give each persistent session's page a window of its own", async () => {
    const [p1, p2] = await Promise.all([
      manager.createSession("w1", { persistent: true }),
      manager.createSession("w2", { persistent: true }),
    ]);
    const [t1, t2] = await Promise.all([p1.cdpTargetInfo(), p2.cdpTargetInfo()]);

    const browserSession = await (await provider.acquire()).newBrowserCDPSession();
    const windowOf = async (targetId: string): Promise<number> =>
      (await browserSession.send("Browser.getWindowForTarget", { targetId })).windowId;
    const [w1, w2] = await Promise.all([windowOf(t1.targetId), windowOf(t2.targetId)]);
    await browserSession.detach();

    expect(w1).not.toBe(w2);
    expect(await p1.listTabs()).toHaveLength(1);
    expect(await p2.listTabs()).toHaveLength(1);
  });

  it("close only their own pages, leaving other sessions and the browser's own tabs open", async () => {
    const defaultContext = await provider.defaultContext();
    const before = defaultContext?.pages().length ?? 0;
    const [keep, drop] = await Promise.all([
      manager.createSession("keep", { persistent: true }),
      manager.createSession("drop", { persistent: true }),
    ]);
    await Promise.all([keep.navigate(baseUrl), drop.navigate(baseUrl)]);
    expect(defaultContext?.pages()).toHaveLength(before + 2);

    await manager.closeSession("drop");

    expect(defaultContext?.pages()).toHaveLength(before + 1);
    expect(await keep.evaluate("document.title")).toBe("iso");
  });

  it("are refused by a launched browser, which has no default context", async () => {
    const launched = new BrowserProvider(chromiumLauncher({ headless: true }));
    const launchedManager = new SessionManager(launched);
    try {
      await launchedManager.createSession("iso");
      await expect(launchedManager.createSession("p", { persistent: true })).rejects.toBeInstanceOf(
        PersistentContextUnavailableError,
      );
    } finally {
      await launchedManager.closeAll();
      await launched.close();
    }
  });
});
