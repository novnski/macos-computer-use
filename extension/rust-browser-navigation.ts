import { rustDocumentRuntime } from "./rust-browser-dom";
import { withNavigationPolicy } from "./rust-browser-events";
import { Refusal, type Rule } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";

const delivered = (extra: Record<string, unknown> = {}): Reply => ({
  ok: true,
  data: {
    delivery: "delivered_unverified",
    requiresObservation: true,
    ...extra,
  },
});

/**
 * goto, reload, back and forward. Every navigation runs under the redirect policy, including a
 * frame's and a new tab's first one, so a hop to a blocked site fails before its request is sent.
 * Returns undefined for any other operation.
 */
export async function rustBrowserNavigation(
  operation: string,
  params: Record<string, unknown>,
  runtimeParams: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  check: () => Promise<chrome.tabs.Tab>,
  checkUrl: (url: string) => void,
  policy: Rule[],
  dispatched: () => void,
): Promise<Reply | undefined> {
  if (operation === "goto") {
    if (typeof params.url !== "string" || params.url.length > 16384)
      throw new Refusal("invalid_input");
    checkUrl(params.url);
    const framed = Array.isArray(params.frame) && params.frame.length > 0;
    // `initial` is the first navigation of a tab that new_tab opened blank. Only then may a
    // failed load return the tab, as opening a tab on an unreachable URL always did.
    const initial = params.initial === true,
      current = await check();
    if (
      initial &&
      (framed || current.url !== "about:blank" || current.pendingUrl)
    )
      throw new Refusal("invalid_input");
    dispatched();
    const scoped = framed
      ? await rustDocumentRuntime(
          runtimeParams,
          tabId,
          context,
          send,
          checkUrl,
          policy,
        )
      : undefined;
    const navigate = () =>
      (scoped?.send ?? send)("Page.navigate", {
        url: params.url,
        ...(scoped ? { frameId: scoped.frame.id } : {}),
      });
    // A frame's redirect is checked like the tab's; an out-of-process frame is also guarded on
    // its own session, because Chrome may intercept its navigation there.
    let result: Record<string, unknown>;
    try {
      result = await withNavigationPolicy(
        tabId,
        context,
        send,
        checkUrl,
        navigate,
        scoped?.world.session,
      );
    } catch (error) {
      // Chrome shows the refused URL on an error page, and every call (even close) is then
      // refused. Return the blank tab new_tab opened to about:blank so the caller can close it.
      if (
        initial &&
        error instanceof Refusal &&
        error.code === "site_blocked_by_user"
      )
        await context
          .send(tabId, "Page.navigate", { url: "about:blank" })
          .catch(() => {});
      throw error;
    }
    if (result.errorText && !initial) throw new Error("navigation failed");
    return delivered({ loaderId: result.loaderId ?? null });
  }
  if (operation === "reload") {
    dispatched();
    await withNavigationPolicy(tabId, context, send, checkUrl, () =>
      send("Page.reload"),
    );
    return delivered();
  }
  if (operation === "back" || operation === "forward") {
    const history = (await send("Page.getNavigationHistory")) as {
      currentIndex: number;
      entries: { id: number; url: string }[];
    };
    const entry =
      history.entries[history.currentIndex + (operation === "back" ? -1 : 1)];
    if (!entry) throw new Refusal("history_entry_unavailable");
    checkUrl(entry.url);
    await check();
    dispatched();
    await withNavigationPolicy(tabId, context, send, checkUrl, () =>
      context.send(tabId, "Page.navigateToHistoryEntry", {
        entryId: entry.id,
      }),
    );
    return delivered();
  }
  return undefined;
}
