import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { BrowserProvider } from "../src/browser-provider";

class FakeBrowser {
  connected = true;
  closed = false;
  /** What contexts() returns; a connected-over-CDP browser starts with its default context. */
  contextList: unknown[] = [];
  isConnected(): boolean {
    return this.connected;
  }
  contexts(): unknown[] {
    return this.contextList;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
  }
}

function setup(): {
  provider: BrowserProvider;
  browser: FakeBrowser;
  launch: ReturnType<typeof vi.fn>;
} {
  const browser = new FakeBrowser();
  const launch = vi.fn(async () => browser as unknown as Browser);
  return { provider: new BrowserProvider(launch), browser, launch };
}

describe("BrowserProvider", () => {
  it("launches lazily on first acquire", async () => {
    const { provider, launch } = setup();
    expect(launch).not.toHaveBeenCalled();
    await provider.acquire();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("memoizes one browser across concurrent acquires", async () => {
    const { provider, launch } = setup();
    const browsers = await Promise.all(Array.from({ length: 8 }, () => provider.acquire()));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(new Set(browsers).size).toBe(1);
  });

  it("relaunches after the browser disconnects (crash recovery)", async () => {
    const { provider, browser, launch } = setup();
    await provider.acquire();
    browser.connected = false;
    await provider.acquire();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("relaunches after an explicit close", async () => {
    const { provider, launch } = setup();
    await provider.acquire();
    await provider.close();
    await provider.acquire();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("close is a no-op when nothing is open", async () => {
    const { provider, browser } = setup();
    await provider.close();
    await provider.acquire();
    await provider.close();
    expect(browser.closed).toBe(true);
  });

  it("records a connected browser's default context: the one it already has on launch", async () => {
    const { provider, browser } = setup();
    const defaultContext = { name: "default" };
    browser.contextList = [defaultContext];
    expect(await provider.defaultContext()).toBe(defaultContext);
    // contexts created later (isolated sessions) never replace it
    browser.contextList = [{ name: "isolated" }, defaultContext];
    expect(await provider.defaultContext()).toBe(defaultContext);
  });

  it("has no default context for a browser that starts without one, even once others exist", async () => {
    const { provider, browser } = setup();
    await provider.acquire();
    browser.contextList = [{ name: "isolated" }];
    expect(await provider.defaultContext()).toBeNull();
  });

  it("re-records the default context after a relaunch", async () => {
    const { provider, browser } = setup();
    browser.contextList = [{ name: "first" }];
    await provider.acquire();
    browser.connected = false;
    const second = { name: "second" };
    browser.contextList = [second];
    expect(await provider.defaultContext()).toBe(second);
  });
});
