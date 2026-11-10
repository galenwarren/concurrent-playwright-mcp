import path from "node:path";
import type { LaunchOptions } from "./playwright-launcher";
import {
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_MAX_CAPTURE_ENTRIES,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_TABS,
  DEFAULT_VIEWPORT,
  type Viewport,
} from "./session-manager";

/**
 * Security policy for the file/URL-touching tools, enforced at the MCP edge
 * (server.ts) — the untrusted-input boundary — so the domain layer stays pure.
 */
export interface SecurityConfig {
  /** Directory screenshots and storage-state files are written into; paths confined to it. */
  outputDir: string;
  /** If set, uploads are confined to this directory; otherwise unrestricted. */
  uploadDir?: string;
  /** If set and non-empty, navigation is restricted to these origins. */
  allowedOrigins?: readonly string[];
  /** Allow `file:`/`data:` navigation. Default false. */
  allowFileUrls: boolean;
}

/** Safe default policy for library callers of createServer that pass no config. */
export const DEFAULT_SECURITY: SecurityConfig = {
  outputDir: "output",
  allowFileUrls: false,
};

/** Resolved manager bounds (every field defaulted/validated). */
export interface ManagerConfig {
  maxSessions: number;
  idleTimeoutMs: number;
  maxTabs: number;
  maxCaptureEntries: number;
  actionTimeoutMs: number;
  /** Viewport for sessions created without one; `null` disables emulation. */
  defaultViewport: Viewport | null;
}

/** How the server is exposed: stdio (default) or a Streamable HTTP listener. */
export interface TransportConfig {
  mode: "stdio" | "http";
  host: string;
  port: number;
  /** Extra Host header values accepted in http mode (DNS-rebinding allowlist). */
  allowedHosts?: string[];
  /**
   * How http mode scopes browser sessions: `per-connection` gives each MCP connection its own
   * session namespace, closed with the connection; `shared` keeps one namespace for the whole
   * server, reachable from any connection, and serves MCP statelessly. Unset: `per-connection`.
   */
  httpSessions?: HttpSessionsMode;
}

export type HttpSessionsMode = "per-connection" | "shared";

/** The response cache sessions can opt into (`cacheTtlSeconds` on create). */
export interface CacheConfig {
  /** Directory the cached responses are kept in, across restarts. */
  dir: string;
  /** Cap on the cached bodies' total size; least recently used entries are evicted past it. */
  maxBytes: number;
  /**
   * Domains whose responses are cached only under the strict rules (no `no-store`, no
   * `Set-Cookie`). Each matches its own host and every subdomain. Empty: none.
   */
  strictDomains: readonly string[];
}

export const DEFAULT_CACHE_MAX_MB = 1024;

/** The full resolved configuration the CLI wires into the server. */
export interface AppConfig {
  launch: LaunchOptions;
  manager: ManagerConfig;
  security: SecurityConfig;
  transport: TransportConfig;
  /** Unset: no response cache, so sessions can't ask for one. */
  cache?: CacheConfig;
}

type Env = Record<string, string | undefined>;

/** Warnings go to stderr — stdout is reserved for the JSON-RPC channel. */
function warn(message: string): void {
  console.error(`[concurrent-playwright-mcp] ${message}`);
}

function envFlag(env: Env, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined) {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") {
    return true;
  }
  if (normalized === "0" || normalized === "false") {
    return false;
  }
  warn(
    `${name}='${value}' is not a recognized boolean (use true/false); using ${String(fallback)}.`,
  );
  return fallback;
}

function envInt(env: Env, name: string, fallback: number, min: number): number {
  const value = env[name];
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed)) {
    warn(`${name}='${value}' is not an integer; using ${String(fallback)}.`);
    return fallback;
  }
  if (parsed < min) {
    warn(`${name}='${value}' is below the minimum ${String(min)}; using ${String(fallback)}.`);
    return fallback;
  }
  return parsed;
}

function parseTransportMode(env: Env): "stdio" | "http" {
  const value = env.PW_TRANSPORT;
  if (value === undefined) {
    return "stdio";
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "stdio" || normalized === "http") {
    return normalized;
  }
  warn(`PW_TRANSPORT='${value}' is not 'stdio' or 'http'; using stdio.`);
  return "stdio";
}

function parseHttpSessions(env: Env): HttpSessionsMode {
  const value = env.PW_HTTP_SESSIONS;
  if (value === undefined) {
    return "per-connection";
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "per-connection" || normalized === "shared") {
    return normalized;
  }
  warn(`PW_HTTP_SESSIONS='${value}' is not 'per-connection' or 'shared'; using per-connection.`);
  return "per-connection";
}

/** Parse `WIDTHxHEIGHT` (positive integers) or `none` (no viewport emulation). */
function parseViewport(env: Env, name: string): Viewport | null {
  const value = env[name];
  if (value === undefined) {
    return DEFAULT_VIEWPORT;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "none") {
    return null;
  }
  const match = /^([1-9]\d*)x([1-9]\d*)$/.exec(normalized);
  if (match?.[1] === undefined || match[2] === undefined) {
    warn(
      `${name}='${value}' is not WIDTHxHEIGHT or 'none'; using ${formatViewport(DEFAULT_VIEWPORT)}.`,
    );
    return DEFAULT_VIEWPORT;
  }
  return { width: Number(match[1]), height: Number(match[2]) };
}

function formatViewport(viewport: Viewport | null): string {
  return viewport === null ? "none" : `${String(viewport.width)}x${String(viewport.height)}`;
}

/** Parse a comma-separated origin list, normalizing each to scheme://host:port. */
function parseOrigins(env: Env, name: string): string[] | undefined {
  const value = env[name];
  if (value === undefined) {
    return undefined;
  }
  const origins: string[] = [];
  for (const raw of value.split(",")) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      continue;
    }
    try {
      origins.push(new URL(trimmed).origin);
    } catch {
      warn(`${name}: '${trimmed}' is not a valid origin URL; ignoring it.`);
    }
  }
  return origins.length > 0 ? origins : undefined;
}

/** Parse a comma-separated list of non-empty tokens (e.g. allowed Host headers). */
function parseList(env: Env, name: string): string[] | undefined {
  const value = env[name];
  if (value === undefined) {
    return undefined;
  }
  const items = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  return items.length > 0 ? items : undefined;
}

/**
 * Resolve the full configuration from environment variables, validating and
 * warning (to stderr) on bad values rather than silently misbehaving. Pure in
 * its `env` argument so it can be unit-tested without touching `process.env`.
 */
export function loadConfig(env: Env = process.env): AppConfig {
  const launch: LaunchOptions = { headless: envFlag(env, "PW_HEADLESS", true) };
  const executablePath = env.PW_EXECUTABLE_PATH;
  if (executablePath !== undefined) {
    launch.executablePath = executablePath;
  }
  const proxyUrl = env.PW_PROXY_URL?.trim();
  const proxyUsername = env.PW_PROXY_USERNAME;
  const proxyPassword = env.PW_PROXY_PASSWORD;
  if (proxyUrl !== undefined && proxyUrl !== "") {
    launch.proxy = {
      server: proxyUrl,
      ...(proxyUsername !== undefined ? { username: proxyUsername } : {}),
      ...(proxyPassword !== undefined ? { password: proxyPassword } : {}),
    };
  } else if (proxyUsername !== undefined || proxyPassword !== undefined) {
    warn("PW_PROXY_USERNAME/PW_PROXY_PASSWORD are set without PW_PROXY_URL; ignoring them.");
  }

  const manager: ManagerConfig = {
    maxSessions: envInt(env, "PW_MAX_SESSIONS", DEFAULT_MAX_SESSIONS, 1),
    idleTimeoutMs: envInt(env, "PW_IDLE_TIMEOUT_MS", 0, 0),
    maxTabs: envInt(env, "PW_MAX_TABS", DEFAULT_MAX_TABS, 1),
    maxCaptureEntries: envInt(env, "PW_MAX_CAPTURE", DEFAULT_MAX_CAPTURE_ENTRIES, 1),
    actionTimeoutMs: envInt(env, "PW_ACTION_TIMEOUT_MS", DEFAULT_ACTION_TIMEOUT_MS, 1),
    defaultViewport: parseViewport(env, "PW_VIEWPORT"),
  };

  const allowedOrigins = parseOrigins(env, "PW_ALLOWED_ORIGINS");
  const uploadDir = env.PW_UPLOAD_DIR;
  const security: SecurityConfig = {
    outputDir: path.resolve(env.PW_OUTPUT_DIR ?? "output"),
    allowFileUrls: envFlag(env, "PW_ALLOW_FILE_URLS", false),
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
    ...(uploadDir !== undefined ? { uploadDir: path.resolve(uploadDir) } : {}),
  };

  const host = env.PW_HOST?.trim();
  const allowedHosts = parseList(env, "PW_ALLOWED_HOSTS");
  const transport: TransportConfig = {
    mode: parseTransportMode(env),
    host: host !== undefined && host !== "" ? host : "127.0.0.1",
    port: envInt(env, "PW_PORT", 3000, 1),
    httpSessions: parseHttpSessions(env),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
  };

  const cacheDir = env.PW_CACHE_DIR?.trim();
  const cacheMaxMb = envInt(env, "PW_CACHE_MAX_MB", DEFAULT_CACHE_MAX_MB, 1);
  if ((cacheDir === undefined || cacheDir === "") && env.PW_CACHE_MAX_MB !== undefined) {
    warn("PW_CACHE_MAX_MB is set without PW_CACHE_DIR; ignoring it.");
  }
  const strictDomains = (parseList(env, "PW_CACHE_STRICT_DOMAINS") ?? [])
    .map((domain) => domain.toLowerCase().replace(/^\./, ""))
    .filter((domain) => domain !== "");
  if ((cacheDir === undefined || cacheDir === "") && env.PW_CACHE_STRICT_DOMAINS !== undefined) {
    warn("PW_CACHE_STRICT_DOMAINS is set without PW_CACHE_DIR; ignoring it.");
  }

  return {
    launch,
    manager,
    security,
    transport,
    ...(cacheDir !== undefined && cacheDir !== ""
      ? {
          cache: {
            dir: path.resolve(cacheDir),
            maxBytes: cacheMaxMb * 1024 * 1024,
            strictDomains,
          },
        }
      : {}),
  };
}

/** One-line, stderr-safe summary of the effective config, for startup logging. */
export function describeConfig(config: AppConfig): string {
  const { launch, manager, security, transport, cache } = config;
  const where =
    transport.mode === "http" ? `http://${transport.host}:${String(transport.port)}` : "stdio";
  return [
    `transport=${where}`,
    ...(transport.mode === "http"
      ? [`httpSessions=${transport.httpSessions ?? "per-connection"}`]
      : []),
    `headless=${String(launch.headless ?? true)}`,
    // Server only — credentials are never logged.
    `proxy=${launch.proxy?.server ?? "(none)"}${launch.proxy?.username !== undefined || launch.proxy?.password !== undefined ? " (auth)" : ""}`,
    `maxSessions=${String(manager.maxSessions)}`,
    `idleTimeoutMs=${String(manager.idleTimeoutMs)}`,
    `maxTabs=${String(manager.maxTabs)}`,
    `maxCapture=${String(manager.maxCaptureEntries)}`,
    `actionTimeoutMs=${String(manager.actionTimeoutMs)}`,
    `viewport=${formatViewport(manager.defaultViewport)}`,
    `outputDir=${security.outputDir}`,
    `allowFileUrls=${String(security.allowFileUrls)}`,
    `allowedOrigins=${security.allowedOrigins ? security.allowedOrigins.join(",") : "(any)"}`,
    `uploadDir=${security.uploadDir ?? "(unrestricted)"}`,
    `cache=${cache === undefined ? "(off)" : `${cache.dir}:${String(cache.maxBytes / (1024 * 1024))}MB`}`,
    ...(cache === undefined
      ? []
      : [
          `cacheStrict=${cache.strictDomains.length > 0 ? cache.strictDomains.join(",") : "(none)"}`,
        ]),
  ].join(" ");
}
