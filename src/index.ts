export {
  SessionManager,
  DEFAULT_VIEWPORT,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_TABS,
  DEFAULT_MAX_CAPTURE_ENTRIES,
  DEFAULT_ACTION_TIMEOUT_MS,
} from "./session-manager";
export type {
  CommonSessionOptions,
  CreateSessionOptions,
  IsolatedSessionOptions,
  PersistentSessionOptions,
  SessionManagerOptions,
  Viewport,
} from "./session-manager";

export { BrowserProvider } from "./browser-provider";
export type { BrowserLauncher } from "./browser-provider";

export {
  SessionError,
  SessionNotFoundError,
  DuplicateSessionError,
  SessionLimitError,
  TabLimitError,
  TabOutOfRangeError,
  InvalidArgumentError,
  ElementRefError,
  NavigationBlockedError,
  PathNotAllowedError,
  PersistentContextUnavailableError,
  ResponseCacheUnavailableError,
} from "./errors";
export type { SessionErrorCode } from "./errors";

export { BrowserSession } from "./session";
export { openWindowPage, DEFAULT_OPEN_WINDOW_TIMEOUT_MS } from "./window-opener";
export type {
  BrowserSessionOptions,
  CdpTargetInfo,
  ConsoleMessage,
  ElementTarget,
  FormField,
  NetworkResponse,
  TabInfo,
  WaitForState,
} from "./session";

export { assertUrlAllowed } from "./policy/url-policy";
export type { UrlPolicy } from "./policy/url-policy";
export { resolveWithinDir } from "./policy/path-policy";

export { chromiumLauncher } from "./playwright-launcher";
export type { LaunchOptions, ProxyOptions } from "./playwright-launcher";

export { createServer } from "./server";
export { start } from "./start";
export type { RunningTransport } from "./transport/stdio";

export {
  ResponseCache,
  attachResponseCache,
  isCacheableRequest,
  isCacheableResponse,
  matchesDomain,
} from "./response-cache";
export type { CachedResponse, HeaderEntry, ResponseCacheOptions } from "./response-cache";

export { loadConfig, describeConfig, DEFAULT_SECURITY, DEFAULT_CACHE_MAX_MB } from "./config";
export type {
  AppConfig,
  CacheConfig,
  HttpSessionsMode,
  ManagerConfig,
  TransportConfig,
  SecurityConfig,
} from "./config";
