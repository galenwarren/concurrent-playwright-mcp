import type { Browser, BrowserContext, Page } from "playwright";
import { pageTargetInfo } from "./session";

/** How long to wait for Playwright to announce the page for a newly created window. */
export const DEFAULT_OPEN_WINDOW_TIMEOUT_MS = 10_000;

/**
 * Open a blank page in a new window of `context` and return it.
 *
 * Playwright's `context.newPage()` can't ask for a window: in a context that
 * already has one (e.g. a connected browser's persistent default context), the
 * page opens as a tab in an existing window, where it's hidden (and throttled)
 * whenever another tab is in front. So this creates the target over CDP with
 * `newWindow: true` instead, then picks the matching page out of the context's
 * "page" events by target id — other sessions may be opening windows at the
 * same moment, so the first page to appear isn't necessarily ours.
 */
export async function openWindowPage(
  browser: Browser,
  context: BrowserContext,
  timeoutMs: number = DEFAULT_OPEN_WINDOW_TIMEOUT_MS,
): Promise<Page> {
  // Listen before creating the target, so its page can't be announced unseen.
  const arrived: Page[] = [];
  let wake: () => void = () => undefined;
  const onPage = (page: Page): void => {
    arrived.push(page);
    wake();
  };
  context.on("page", onPage);

  const browserSession = await browser.newBrowserCDPSession();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { targetId } = await browserSession.send("Target.createTarget", {
      url: "about:blank",
      newWindow: true,
    });

    const find = async (): Promise<Page> => {
      for (let seen = 0; ; seen++) {
        while (seen >= arrived.length) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const page = arrived[seen];
        if (page !== undefined && (await isTarget(context, page, targetId))) {
          return page;
        }
      }
    };
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `the page for new window target ${targetId} did not appear within ${String(timeoutMs)}ms`,
          ),
        );
      }, timeoutMs);
    });

    try {
      return await Promise.race([find(), timedOut]);
    } catch (error) {
      // Don't leave a window behind that no session owns.
      await browserSession.send("Target.closeTarget", { targetId });
      throw error;
    }
  } finally {
    clearTimeout(timer);
    context.off("page", onPage);
    await browserSession.detach();
  }
}

/** Whether `page` is the CDP target `targetId`. */
async function isTarget(context: BrowserContext, page: Page, targetId: string): Promise<boolean> {
  try {
    return (await pageTargetInfo(context, page)).targetId === targetId;
  } catch {
    // Another session's page that closed before we could look at it: not ours.
    return false;
  }
}
