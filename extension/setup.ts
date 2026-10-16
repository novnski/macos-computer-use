function required<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}
const card = required<HTMLElement>("#card");
const badge = required<HTMLElement>("#badge");
const connectionStatus = required<HTMLElement>("#status");
const detail = required<HTMLElement>("#detail");
const raw = required<HTMLElement>("#raw");
const help = required<HTMLElement>("#help");
const retry = required<HTMLButtonElement>("#retry");
const retryLabel = required<HTMLElement>("#retry-label");

type Stored = { connected?: boolean; error?: string | null };
type Tone = "ok" | "wait" | "warn" | "bad";
type View = {
  tone: Tone;
  title: string;
  detail: string;
  raw?: string;
  help?: boolean;
  retry?: boolean;
};
const icons: Record<Exclude<Tone, "wait">, string> = {
  ok: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  warn: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.8a1 1 0 01.87.5l6 10.4A1 1 0 0114 14.2H2a1 1 0 01-.87-1.5l6-10.4A1 1 0 018 1.8zm0 9.2a1 1 0 100 2 1 1 0 000-2zm0-5.5a.9.9 0 00-.9.95l.2 3.1a.7.7 0 001.4 0l.2-3.1A.9.9 0 008 5.5z"/></svg>',
  bad: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
};
// The background stores this exact text while a native connection is starting.
const connecting = "Connecting to the desktop helper…";
const answerTimeoutMs = 10000;
let retrying = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let timedOut = false;
let connectingSince: number | undefined;

/** Maps the background's stored connection state to one specific, actionable view. */
function classify(state: Stored | undefined): View {
  if (!state || (state.connected === undefined && !state.error))
    return {
      tone: "wait",
      title: "Checking connection…",
      detail: "Looking for macOS Computer Use on this Mac.",
    };
  if (state.connected)
    return {
      tone: "ok",
      title: "Connected to your Mac",
      detail:
        "Your agent can work in this Chrome profile's tabs while you keep browsing. You can close this page.",
    };
  const error = state.error ?? "";
  if (error === connecting)
    return timedOut
      ? {
          tone: "warn",
          title: "No answer yet",
          detail:
            "The desktop helper has not confirmed the connection. Check that macOS Computer Use is installed, then retry.",
          help: true,
          retry: true,
        }
      : {
          tone: "wait",
          title: "Connecting…",
          detail: "Starting the desktop helper on this Mac.",
        };
  if (/native messaging host not found/i.test(error))
    return {
      tone: "bad",
      title: "macOS Computer Use isn't installed",
      detail:
        "Chrome can't find the macOS Computer Use helper on this Mac. Install it, then retry.",
      raw: error,
      help: true,
      retry: true,
    };
  if (/forbidden/i.test(error))
    return {
      tone: "bad",
      title: "This copy isn't allowed",
      detail:
        "The installed helper accepts only the extension in the macOS Computer Use folder. Load that folder unpacked, then retry.",
      raw: error,
      retry: true,
    };
  return {
    tone: "warn",
    title: "Disconnected",
    detail:
      "The desktop helper stopped. Chrome reconnects automatically after a short wait, or you can retry now.",
    raw: error,
    retry: true,
  };
}
function render(view: View) {
  card.dataset.tone = view.tone;
  badge.innerHTML =
    view.tone === "wait" ? '<span class="spin"></span>' : icons[view.tone];
  connectionStatus.textContent = view.title;
  detail.textContent = view.detail;
  raw.textContent = view.raw ?? "";
  help.hidden = !view.help;
  const busy = retrying && view.tone === "wait";
  retry.hidden = view.tone === "ok" || (view.tone === "wait" && !retrying);
  retry.disabled = busy;
  retry.setAttribute("aria-busy", String(busy));
  retryLabel.textContent = busy ? "Connecting…" : "Retry connection";
  retry.className = view.retry ? "primary" : "";
}
async function refresh() {
  try {
    const state = (await chrome.runtime.sendMessage({
      type: "setup-status",
    })) as Stored | undefined;
    if (state?.connected || (state?.error && state.error !== connecting)) {
      retrying = false;
      timedOut = false;
      connectingSince = undefined;
      clearTimeout(retryTimer);
    } else if (state?.error === connecting && connectingSince === undefined) {
      // Any connection attempt, including the background's own, gets the same bounded wait.
      connectingSince = Date.now();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(expire, answerTimeoutMs);
    }
    render(classify(state));
  } catch {
    retrying = false;
    render({
      tone: "warn",
      title: "Extension is restarting",
      detail:
        "Chrome restarted this extension's background. Reopen this page in a moment.",
      retry: false,
    });
  }
}
function expire() {
  timedOut = true;
  retrying = false;
  void refresh();
}
retry.addEventListener("click", async () => {
  if (retrying) return;
  retrying = true;
  timedOut = false;
  connectingSince = Date.now();
  render({
    tone: "wait",
    title: "Connecting…",
    detail: "Starting the desktop helper on this Mac.",
  });
  clearTimeout(retryTimer);
  // The background answers before the helper confirms; the result arrives through storage.
  retryTimer = setTimeout(expire, answerTimeoutMs);
  try {
    await chrome.runtime.sendMessage({ type: "setup-reconnect" });
  } catch {
    retrying = false;
    clearTimeout(retryTimer);
  }
  await refresh();
});
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "session") void refresh();
});
void refresh();

export {};
