import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";

type Frame = {
  capturedMs: number;
  source: string;
  image: Record<string, unknown>;
};
type Action = { t: number; kind: string; x?: number; y?: number };
type Recording = {
  id: string;
  client: string;
  task: string;
  tabId: number;
  state: string;
  started: number;
  stopped?: number;
  reason?: string;
  fps: number;
  maxDurationMs: number;
  halting?: Promise<void>;
  maxWidth: number;
  frames: Frame[];
  bytes: number;
  actions: Action[];
  pending?: Promise<void>;
  timer?: ReturnType<typeof setInterval>;
  limit?: ReturnType<typeof setTimeout>;
  capture: () => Promise<Reply>;
  send: Send;
  check: () => Promise<unknown>;
  active: () => void;
  script?: string;
  cursorHidden: boolean;
  cursorWasHidden: boolean;
};
const recordings = new Map<string, Recording>();
const integer = (v: unknown, f: number, min: number, max: number) => {
  const n = v === undefined ? f : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max)
    throw new Refusal("invalid_input");
  return n;
};
const matches = (
  r: Recording,
  f: { client?: string; task?: string; tabId?: number },
) =>
  (f.client === undefined || r.client === f.client) &&
  (f.task === undefined || r.task === f.task) &&
  (f.tabId === undefined || r.tabId === f.tabId);
// This rule hides the extension's existing activity cursor; it never alters user page content.
const cursor =
  "(()=>{const id='mcu-rust-recording-cursor';if(!document.getElementById(id)){const style=document.createElement('style');style.id=id;style.textContent='[data-macos-computer-use-cursor],#macos-computer-use-cursor{visibility:hidden!important}';(document.head||document.documentElement).appendChild(style);}})()";
async function restore(r: Recording) {
  if (r.script)
    await chrome.debugger
      .sendCommand(
        { tabId: r.tabId },
        "Page.removeScriptToEvaluateOnNewDocument",
        { identifier: r.script },
      )
      .catch(() => {});
  if (r.cursorHidden)
    await chrome.debugger
      .sendCommand({ tabId: r.tabId }, "Runtime.evaluate", {
        expression:
          "document.getElementById('mcu-rust-recording-cursor')?.remove()",
      })
      .catch(() => {});
  r.cursorHidden = false;
}
async function capture(r: Recording) {
  if (r.pending || r.state !== "running") return;
  r.pending = (async () => {
    await r.check();
    const reply = await r.capture();
    r.active();
    if (!reply.ok || !reply.data || typeof reply.data.data !== "string")
      throw new Error("recording_capture_failed");
    if (Date.now() - r.started > r.maxDurationMs) {
      r.reason = "duration_limit";
      return;
    }
    const bytes = Math.ceil((reply.data.data.length * 3) / 4);
    if (r.bytes + bytes > 64 * 1024 * 1024 || r.frames.length >= 3000) {
      r.reason = "byte_limit";
      await halt(r, true);
      return;
    }
    r.frames.push({
      capturedMs: Date.now() - r.started,
      source: "capture",
      image: reply.data,
    });
    r.bytes += bytes;
  })()
    .catch(async (error) => {
      r.state = "interrupted";
      r.reason = String(error).slice(0, 160);
      r.frames = [];
      r.bytes = 0;
      clearInterval(r.timer);
      clearTimeout(r.limit);
      await restore(r);
    })
    .finally(() => {
      r.pending = undefined;
    });
  await r.pending;
}
async function halt(r: Recording, fromCapture = false) {
  if (r.halting) {
    if (!fromCapture) await r.halting;
    return;
  }
  clearInterval(r.timer);
  clearTimeout(r.limit);
  if (r.state === "running") r.state = "captured";
  r.halting = (async () => {
    if (!fromCapture) await r.pending;
    r.stopped =
      r.reason === "duration_limit" ? r.started + r.maxDurationMs : Date.now();
    await restore(r);
  })();
  await r.halting;
}
export function recordBrowserAction(
  tabId: number,
  kind: string,
  params: Record<string, unknown> = {},
) {
  for (const r of recordings.values())
    if (r.tabId === tabId && r.state === "running") {
      if (r.actions.length < 2000)
        r.actions.push({
          t: Date.now() - r.started,
          kind: kind.slice(0, 40),
          ...(typeof params.x === "number" && typeof params.y === "number"
            ? { x: params.x, y: params.y }
            : {}),
        });
      setTimeout(() => void capture(r), 200);
    }
}
export function recordingEvent(
  _tabId: number,
  _method: string,
  _params: Record<string, unknown>,
) {}
export async function disposeRecordings(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [key, r] of recordings)
    if (matches(r, filter)) {
      recordings.delete(key);
      r.state = "interrupted";
      r.reason = "browser session ended";
      await halt(r);
      await r.pending;
      r.frames = [];
      r.actions = [];
    }
}
export async function recordingOperation(
  operation: string,
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  check: () => Promise<unknown>,
  take: () => Promise<Reply>,
  markDispatched: () => void,
): Promise<Reply> {
  const key = `${context.client}:${tabId}`;
  let r = recordings.get(key);
  if (operation === "recording_status")
    return {
      ok: true,
      data: r
        ? {
            id: r.id,
            state: r.state,
            elapsedMs: (r.stopped ?? Date.now()) - r.started,
            frames: r.frames.length,
            frameBytes: r.bytes,
            capturing: !!r.pending,
            fps: r.fps,
            lastFrameMs: r.frames.at(-1)?.capturedMs ?? null,
            ...(r.reason ? { reason: r.reason } : {}),
          }
        : { state: "idle" },
    };
  if (operation === "recording_start") {
    if (r && (r.state === "running" || r.state === "captured"))
      throw new Refusal("recording_already_running");
    if (
      [...recordings.values()].some(
        (other) =>
          other.tabId === tabId &&
          (other.state === "running" || other.state === "captured"),
      )
    )
      throw new Refusal("recording_already_running");
    if (recordings.size >= 8) throw new Refusal("browser_service_busy");
    const maxDurationMs = integer(params.maxDurationMs, 60000, 1000, 300000),
      fps = integer(params.fps, 5, 1, 10),
      maxWidth = integer(params.maxWidth, 800, 320, 1600);
    r = {
      id: crypto.randomUUID(),
      client: context.client,
      task: context.task,
      tabId,
      state: "running",
      started: Date.now(),
      fps,
      maxDurationMs,
      maxWidth,
      frames: [],
      bytes: 0,
      actions: [],
      capture: take,
      send,
      check,
      active: context.active,
      cursorHidden: false,
      cursorWasHidden: false,
    };
    recordings.set(key, r);
    const current = r;
    r.limit = setTimeout(
      () => {
        current.reason = "duration_limit";
        void halt(current);
      },
      Math.max(0, maxDurationMs - (Date.now() - r.started)),
    );
    try {
      markDispatched();
      const script = await send("Page.addScriptToEvaluateOnNewDocument", {
        source: cursor,
      });
      r.script = String(script.identifier);
      await send("Runtime.evaluate", { expression: cursor });
      r.cursorHidden = true;
      r.cursorWasHidden = true;
      await capture(r);
      if (r.state === "interrupted")
        throw new Error("recording_capture_failed");
      if (r.state !== "running" && !r.frames.length)
        throw new Refusal("recording_empty");
    } catch (error) {
      recordings.delete(key);
      await halt(r);
      throw error;
    }
    if (r.state === "running")
      r.timer = setInterval(() => void capture(current), 1000 / fps);
    return {
      ok: true,
      data: {
        id: r.id,
        startedAt: new Date(r.started).toISOString(),
        maxDurationMs,
        fps,
        maxWidth,
      },
    };
  }
  if (!r) throw new Refusal("recording_not_running");
  if (r.state === "interrupted") throw new Refusal("recording_interrupted");
  if (operation === "recording_stop") {
    if (
      params.keepFrames !== undefined &&
      typeof params.keepFrames !== "boolean"
    )
      throw new Refusal("invalid_input");
    if (r.state === "running") {
      await capture(r);
      await halt(r);
    }
    await r.pending;
    await r.halting;
    context.active();
    if (r.state === "interrupted") throw new Refusal("recording_interrupted");
    if (!r.frames.length) throw new Refusal("recording_empty");
    return {
      ok: true,
      data: {
        id: r.id,
        durationMs: (r.stopped ?? Date.now()) - r.started,
        maxWidth: r.maxWidth,
        frames: r.frames.length,
        actions: r.actions,
        autoStopped: !!r.reason,
        reason: r.reason,
        keepFrames: params.keepFrames === true,
        cursorHidden: r.cursorWasHidden,
      },
    };
  }
  if (operation === "recording_frame" || operation === "recording_discard") {
    if (params.id !== r.id || r.state !== "captured")
      throw new Refusal("browser_scope_denied");
    if (operation === "recording_discard") {
      recordings.delete(key);
      r.frames = [];
      r.actions = [];
      return { ok: true, data: { discarded: true } };
    }
    const index = integer(params.index, 0, 0, 2999);
    const frame = r.frames[index];
    if (!frame) throw new Refusal("recording_empty");
    const data = { ...frame, eof: index + 1 === r.frames.length };
    return { ok: true, data };
  }
  throw new Refusal("unsupported_api");
}
