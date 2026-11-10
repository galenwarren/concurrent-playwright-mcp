import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BrowserProvider } from "../src/browser-provider";
import type { AppConfig, HttpSessionsMode } from "../src/config";
import { runHttp } from "../src/transport/http";
import type { RunningTransport } from "../src/transport/stdio";

/** A fake page: enough for browser_navigate to run without Chromium. */
class FakePage {
  #url = "about:blank";
  #closed = false;
  on(): void {
    /* no page events in this test */
  }
  isClosed(): boolean {
    return this.#closed;
  }
  async close(): Promise<void> {
    this.#closed = true;
  }
  async goto(url: string): Promise<null> {
    this.#url = url;
    return null;
  }
  url(): string {
    return this.#url;
  }
}

/** A fake browser so the HTTP transport can be tested without Chromium. */
class FakeContext {
  closed = false;
  on(): void {
    /* no page events in this test */
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  pages(): unknown[] {
    return [];
  }
  async newPage(): Promise<FakePage> {
    return new FakePage();
  }
}

class FakeBrowser {
  readonly created: FakeContext[] = [];
  isConnected(): boolean {
    return true;
  }
  contexts(): unknown[] {
    return [];
  }
  async newContext(): Promise<BrowserContext> {
    const context = new FakeContext();
    this.created.push(context);
    return context as unknown as BrowserContext;
  }
  async close(): Promise<void> {
    /* no-op */
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      srv.close(() => {
        resolve(port);
      });
    });
  });
}

function configFor(port: number, httpSessions?: HttpSessionsMode, idleTimeoutMs = 0): AppConfig {
  return {
    launch: {},
    manager: {
      maxSessions: 50,
      idleTimeoutMs,
      maxTabs: 20,
      maxCaptureEntries: 1000,
      actionTimeoutMs: 15000,
      defaultViewport: { width: 1440, height: 900 },
    },
    security: { outputDir: "output", allowFileUrls: false },
    transport: {
      mode: "http",
      host: "127.0.0.1",
      port,
      ...(httpSessions !== undefined ? { httpSessions } : {}),
    },
  };
}

function firstText(result: CallToolResult): string {
  const block = result.content[0];
  return block?.type === "text" ? block.text : "";
}

/** One server under test plus the MCP clients connected to it. */
function useServer(httpSessions?: HttpSessionsMode) {
  const state = {
    transport: undefined as RunningTransport | undefined,
    provider: undefined as BrowserProvider | undefined,
    browser: new FakeBrowser(),
    url: new URL("http://127.0.0.1/"),
    clients: [] as Client[],
  };

  /** Start the server; tests that need other settings (idle timeout) call it themselves. */
  async function start(idleTimeoutMs = 0): Promise<void> {
    const port = await freePort();
    state.url = new URL(`http://127.0.0.1:${String(port)}/`);
    state.browser = new FakeBrowser();
    const browser = state.browser;
    state.provider = new BrowserProvider(async () => browser as unknown as Browser);
    state.transport = await runHttp(configFor(port, httpSessions, idleTimeoutMs), state.provider);
  }

  afterEach(async () => {
    await Promise.all(state.clients.map((c) => c.close()));
    state.clients.length = 0;
    await state.transport?.close();
    await state.provider?.close();
    state.transport = undefined;
    state.provider = undefined;
  });

  /** A new MCP client with its own connection (and its own initialize). */
  async function connect(): Promise<Client> {
    const client = new Client({ name: "http-test", version: "0.0.0" });
    // Bridge the SDK transport's optional-sessionId typing under exactOptionalPropertyTypes.
    const clientTransport = new StreamableHTTPClientTransport(state.url) as unknown as Parameters<
      typeof client.connect
    >[0];
    await client.connect(clientTransport);
    state.clients.push(client);
    return client;
  }

  return { state, start, connect };
}

async function callResult(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  return firstText(await callResult(client, name, args));
}

/**
 * Send a raw request (node:http, so the Host header can be forged). A fresh socket
 * per request (`agent: false`): Node's keep-alive global agent would reuse a socket
 * the `connection: close` exchange already ended, and the next request then fails.
 */
function rawRequest(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { method, agent: false, headers: { connection: "close", ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "raw", version: "0.0.0" },
  },
});
const POST_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

describe("Streamable HTTP transport (per-connection sessions, the default)", () => {
  const { state, start, connect } = useServer();

  beforeEach(async () => {
    await start();
  });

  it("serves tools/list over HTTP", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(24);
    expect(tools.map((t) => t.name)).toContain("browser_create_session");
  });

  it("round-trips a session lifecycle", async () => {
    const client = await connect();
    await call(client, "browser_create_session", { sessionId: "x" });
    expect(await call(client, "browser_list_sessions", {})).toContain("x");
  });

  it("isolates session namespaces between separate clients", async () => {
    const a = await connect();
    const b = await connect();
    await call(a, "browser_create_session", { sessionId: "owned-by-a" });

    expect(await call(a, "browser_list_sessions", {})).toContain("owned-by-a");
    // b is a separate connection with its own SessionManager → cannot see a's session.
    expect(await call(b, "browser_list_sessions", {})).not.toContain("owned-by-a");
  });

  it("does not find another connection's session by its id", async () => {
    const a = await connect();
    const b = await connect();
    await call(a, "browser_create_session", { sessionId: "owned-by-a" });

    const result = await callResult(b, "browser_navigate", {
      sessionId: "owned-by-a",
      url: "https://example.com/",
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("SESSION_NOT_FOUND");
  });

  it("closes a connection's browser sessions when the connection is terminated", async () => {
    const a = await connect();
    await call(a, "browser_create_session", { sessionId: "s" });
    const transport = a.transport as unknown as StreamableHTTPClientTransport;
    await transport.terminateSession();
    await vi.waitFor(() => {
      expect(state.browser.created[0]?.closed).toBe(true);
    });
  });

  it("rejects a non-initialize POST without a session (400)", async () => {
    const res = await fetch(state.url, {
      method: "POST",
      headers: { ...POST_HEADERS, connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    await res.text();
    expect(res.status).toBe(400);
  });

  it("rejects a GET without a session (400)", async () => {
    const res = await fetch(state.url, {
      method: "GET",
      headers: { accept: "text/event-stream", connection: "close" },
    });
    await res.text();
    expect(res.status).toBe(400);
  });
});

describe("Streamable HTTP transport (shared sessions)", () => {
  const { state, start, connect } = useServer("shared");

  it("serves tools/list over HTTP", async () => {
    await start();
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(24);
  });

  it("uses a session created on one connection from a second, separate connection", async () => {
    await start();
    const a = await connect();
    await call(a, "browser_create_session", { sessionId: "shared-1" });

    const b = await connect();
    const navigated = await callResult(b, "browser_navigate", {
      sessionId: "shared-1",
      url: "https://example.com/",
    });
    expect(navigated.isError).not.toBe(true);
    expect(firstText(navigated)).toContain("Navigated to https://example.com/");

    const closed = await callResult(b, "browser_close_session", { sessionId: "shared-1" });
    expect(closed.isError).not.toBe(true);
    expect(state.browser.created[0]?.closed).toBe(true);
    expect(await call(a, "browser_list_sessions", {})).not.toContain("shared-1");
  });

  it("keeps a connection's browser sessions open after the connection closes", async () => {
    await start();
    const a = await connect();
    await call(a, "browser_create_session", { sessionId: "outlives-a" });
    await a.close();

    const b = await connect();
    expect(await call(b, "browser_list_sessions", {})).toContain("outlives-a");
    expect(state.browser.created[0]?.closed).toBe(false);
  });

  it("still evicts an untouched session after the idle timeout", async () => {
    // Fake only the sweeper's interval and the clock; sockets keep real timers.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      await start(60_000);
      const client = await connect();
      await call(client, "browser_create_session", { sessionId: "idle" });
      await call(client, "browser_create_session", { sessionId: "busy" });

      // Keep "busy" in use while "idle" goes untouched past the timeout.
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(30_000);
        await call(client, "browser_navigate", { sessionId: "busy", url: "https://example.com/" });
      }

      await vi.waitFor(async () => {
        const listed = await call(client, "browser_list_sessions", {});
        expect(listed).not.toContain("idle");
        expect(listed).toContain("busy");
      });
      expect(state.browser.created[0]?.closed).toBe(true);
      expect(state.browser.created[1]?.closed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close() closes every session", async () => {
    await start();
    const a = await connect();
    const b = await connect();
    await call(a, "browser_create_session", { sessionId: "one" });
    await call(b, "browser_create_session", { sessionId: "two" });

    await state.transport?.close();
    state.transport = undefined;
    expect(state.browser.created.map((c) => c.closed)).toEqual([true, true]);
  });

  it.each(["GET", "DELETE"])("answers %s with 405 and a JSON-RPC error", async (method) => {
    await start();
    const res = await rawRequest(state.url, method, { accept: "text/event-stream" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("POST");
    expect(JSON.parse(res.body)).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
  });

  it("accepts a good Host and rejects a bad one (DNS-rebinding protection)", async () => {
    await start();
    const good = await rawRequest(
      state.url,
      "POST",
      { ...POST_HEADERS, host: state.url.host },
      INIT_BODY,
    );
    expect(good.status).toBe(200);

    const bad = await rawRequest(
      state.url,
      "POST",
      { ...POST_HEADERS, host: `evil.example:${state.url.port}` },
      INIT_BODY,
    );
    expect(bad.status).toBe(403);
  });

  it("serves a tool call without a prior initialize (stateless)", async () => {
    await start();
    const res = await rawRequest(
      state.url,
      "POST",
      POST_HEADERS,
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain("browser_create_session");
  });

  it("rejects an oversized body (413)", async () => {
    await start();
    const res = await rawRequest(state.url, "POST", POST_HEADERS, "x".repeat(5 * 1024 * 1024));
    expect(res.status).toBe(413);
  });
});
