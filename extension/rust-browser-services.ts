import { contentOperation } from "./rust-browser-content";
import {
  disposeDownloadWaits,
  downloadEventOperation,
} from "./rust-browser-download-events";
import { NetworkCapture } from "./rust-browser-network";
import { Refusal } from "./rust-browser-policy";
import {
  disposeRecordings,
  recordBrowserAction,
  recordingEvent,
  recordingOperation,
} from "./rust-browser-recording";
import {
  browserLines,
  collectBrowserStream,
  discardBrowserBytes,
  readBrowserBytes,
  stashBrowserBytes,
} from "./rust-browser-streams";
import { summarizeTrace } from "./rust-browser-trace-summary";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import {
  browserUploadEvent,
  disposeBrowserUploads,
  stageBrowserUpload,
} from "./rust-browser-upload";

export { recordBrowserAction };
export const serviceFields: Record<string, string[]> = {
  upload_stage: ["id", "frame"],
  snapshot_export: ["text"],
  download_arm: ["timeoutMs"],
  download_poll: ["id"],
  download_cancel: ["id"],
  download_artifact: ["id", "action", "path", "offset", "length"],
  trace_start: ["maxDurationMs", "maxBytes", "categories"],
  trace_stop: [],
  trace_status: [],
  network_start: ["maxRequests"],
  network_summary: ["slowest", "failed"],
  network_stop: ["slowest", "failed"],
  recording_start: ["maxDurationMs", "fps", "maxWidth"],
  recording_stop: ["keepFrames"],
  recording_status: [],
  recording_frame: ["id", "index"],
  recording_discard: ["id"],
  service_read: ["id"],
  download_media: [
    "ref",
    "x",
    "y",
    "node_id",
    "selector",
    "timeoutMs",
    "frame",
  ],
  content_export: ["kind", "type"],
  clipboard_read_items: [],
  clipboard_write_items: ["items"],
};
type Session = {
  client: string;
  task: string;
  tabId: number;
  send: Send;
  check: () => Promise<unknown>;
  active: () => void;
  network?: NetworkCapture;
  trace?: Trace;
};
type Trace = {
  id: string;
  state: string;
  started: number;
  maxBytes: number;
  bufferFull: boolean;
  autoStopped: boolean;
  network: NetworkCapture;
  timer?: ReturnType<typeof setTimeout>;
  complete?: (params: Record<string, unknown>) => void;
  completed?: Record<string, unknown>;
  reject?: (error: Error) => void;
  finishing?: Promise<Record<string, unknown>>;
  result?: Record<string, unknown>;
  reason?: string;
};
const sessions = new Map<string, Session>();
let traceOwner: Session | undefined;
const key = (tabId: number, c: BrowserContext) => `${c.client}:${tabId}`;
export const serviceInteger = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
) => {
  const n = value === undefined ? fallback : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max)
    throw new Refusal("invalid_input");
  return n;
};
export function browserServiceEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) {
  browserUploadEvent(tabId, method, params, sessionId);
  recordingEvent(tabId, method, params);
  for (const session of sessions.values()) {
    if (session.tabId !== tabId) continue;
    session.network?.handle({ method, params });
    session.trace?.network.handle({ method, params });
    const trace = session.trace;
    if (!trace) continue;
    if (
      method === "Tracing.bufferUsage" &&
      Number(params.percentFull ?? 0) >= 0.99
    )
      trace.bufferFull = true;
    if (method === "Tracing.tracingComplete") {
      trace.completed = params;
      trace.complete?.(params);
    }
  }
}
export async function disposeBrowserServices(
  filter: { client?: string; task?: string; tabId?: number } = {},
) {
  discardBrowserBytes(filter);
  disposeBrowserUploads(filter);
  await disposeDownloadWaits(filter);
  await disposeRecordings(filter);
  for (const [id, s] of sessions) {
    if (
      (filter.client !== undefined && s.client !== filter.client) ||
      (filter.task !== undefined && s.task !== filter.task) ||
      (filter.tabId !== undefined && s.tabId !== filter.tabId)
    )
      continue;
    sessions.delete(id);
    const trace = s.trace;
    if (trace) {
      clearTimeout(trace.timer);
      trace.state = "interrupted";
      trace.reason = "browser session ended";
      trace.reject?.(new Error("trace_interrupted"));
      if (traceOwner === s) {
        traceOwner = undefined;
        await chrome.debugger
          .sendCommand({ tabId: s.tabId }, "Tracing.end")
          .catch(() => {});
      }
    }
  }
}
async function finishTrace(s: Session, t: Trace) {
  t.state = "stopping";
  clearTimeout(t.timer);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const complete = new Promise<Record<string, unknown>>((resolve, reject) => {
      t.complete = resolve;
      if (t.completed) resolve(t.completed);
      t.reject = reject;
      timer = setTimeout(() => reject(new Error("trace_timeout")), 30000);
    });
    void complete.catch(() => {});
    if (!t.completed)
      try {
        await s.send("Tracing.end");
      } catch (error) {
        if (!t.completed) throw error;
      }
    const params = await complete;
    if (typeof params.stream !== "string")
      throw new Error("trace_stream_missing");
    const { chunks, bytes, truncated } = await collectBrowserStream(
      (method, params) =>
        method === "IO.close"
          ? (chrome.debugger.sendCommand(
              { tabId: s.tabId },
              method,
              params,
            ) as Promise<Record<string, unknown>>)
          : s.send(method, params),
      params.stream,
      t.maxBytes,
      s.active,
    );
    s.active();
    const parsing = { oversizedLines: 0 };
    const summary = await summarizeTrace(browserLines(chunks, parsing));
    s.active();
    const stream = stashBrowserBytes(s.tabId, s, chunks, bytes, 600000);
    t.result = {
      id: t.id,
      stream,
      bytes,
      durationMs: Date.now() - t.started,
      truncated,
      bufferFull: t.bufferFull,
      dataLoss: params.dataLossOccurred === true,
      summaryIncomplete: truncated || parsing.oversizedLines > 0,
      omittedOversizedLines: parsing.oversizedLines,
      autoStopped: t.autoStopped,
      summary,
      network: t.network.summary(),
    };
    t.state = "done";
    return t.result;
  } catch (error) {
    t.state = "interrupted";
    t.reason = String(error).slice(0, 200);
    throw error;
  } finally {
    clearTimeout(timer);
    t.complete = undefined;
    t.reject = undefined;
    if (traceOwner === s) traceOwner = undefined;
  }
}
export async function runBrowserService(
  operation: string,
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  check: () => Promise<unknown>,
  checkUrl: (url: string) => void,
  markDispatched: () => void,
  capture: () => Promise<Reply>,
  resolveMedia?: () => Promise<Reply>,
): Promise<Reply | undefined> {
  if (!(operation in serviceFields)) return;
  if (operation === "upload_stage")
    return stageBrowserUpload(params, tabId, context, send, checkUrl);
  if (["download_arm", "download_poll", "download_cancel"].includes(operation))
    return downloadEventOperation(
      operation,
      params,
      tabId,
      context,
      check,
      checkUrl,
    );
  if (operation === "download_artifact" || operation === "snapshot_export")
    return { ok: true, data: { authorized: true } };
  if (operation === "service_read")
    return { ok: true, data: readBrowserBytes(tabId, context, params.id) };
  if (operation.startsWith("recording_"))
    return recordingOperation(
      operation,
      params,
      tabId,
      context,
      send,
      check,
      capture,
      markDispatched,
    );
  if (operation === "download_media" || operation === "content_export")
    return contentOperation(
      operation,
      params,
      tabId,
      context,
      send,
      check,
      checkUrl,
      markDispatched,
      resolveMedia,
    );
  if (operation.startsWith("clipboard_"))
    return { ok: true, data: { authorized: true } };
  const id = key(tabId, context);
  let session = sessions.get(id);
  if (!session) {
    if (sessions.size >= 32) throw new Refusal("browser_service_busy");
    session = {
      client: context.client,
      task: context.task,
      tabId,
      send,
      check,
      active: context.active,
    };
    sessions.set(id, session);
  }
  const s = session;
  if (operation === "network_start") {
    if (s.network) throw new Refusal("network_already_running");
    const maxRequests = serviceInteger(params.maxRequests, 2000, 1, 2000);
    s.network = new NetworkCapture(maxRequests);
    try {
      await send("Network.enable");
    } catch (e) {
      s.network = undefined;
      throw e;
    }
    return {
      ok: true,
      data: {
        startedAt: new Date(s.network.startedAt).toISOString(),
        maxRequests,
      },
    };
  }
  if (operation === "network_summary" || operation === "network_stop") {
    if (!s.network) throw new Refusal("network_not_running");
    const data = s.network.summary({
      slowest: serviceInteger(params.slowest, 5, 0, 50),
      failed: serviceInteger(params.failed, 10, 0, 100),
    });
    if (operation === "network_stop") s.network = undefined;
    return { ok: true, data };
  }
  if (operation === "trace_status") {
    const t = s.trace;
    return {
      ok: true,
      data: t
        ? {
            state: t.state,
            id: t.id,
            elapsedMs: Date.now() - t.started,
            ...(t.reason ? { reason: t.reason } : {}),
          }
        : { state: "idle" },
    };
  }
  if (operation === "trace_start") {
    if (
      s.trace &&
      (s.trace.state === "running" || s.trace.state === "stopping")
    )
      throw new Refusal("trace_already_running");
    if (traceOwner) throw new Refusal("trace_busy");
    const maxDurationMs = serviceInteger(
        params.maxDurationMs,
        30000,
        1000,
        120000,
      ),
      maxBytes = serviceInteger(
        params.maxBytes,
        64 * 1024 * 1024,
        1024 * 1024,
        256 * 1024 * 1024,
      );
    const categories = params.categories ?? [
      "devtools.timeline",
      "disabled-by-default-devtools.timeline",
      "disabled-by-default-devtools.timeline.frame",
      "loading",
      "blink.user_timing",
      "toplevel",
      "v8.execute",
      "latencyInfo",
    ];
    if (
      !Array.isArray(categories) ||
      !categories.length ||
      categories.length > 50 ||
      !categories.every(
        (c) => typeof c === "string" && /^[\w.,:*-]{1,100}$/.test(c),
      )
    )
      throw new Refusal("invalid_input");
    const t: Trace = {
      id: crypto.randomUUID(),
      state: "running",
      started: Date.now(),
      maxBytes,
      bufferFull: false,
      autoStopped: false,
      network: new NetworkCapture(),
    };
    s.trace = t;
    traceOwner = s;
    try {
      await send("Network.enable");
      markDispatched();
      await send("Tracing.start", {
        transferMode: "ReturnAsStream",
        streamFormat: "json",
        streamCompression: "none",
        bufferUsageReportingInterval: 500,
        traceConfig: {
          recordMode: "recordUntilFull",
          traceBufferSizeInKb: Math.ceil(maxBytes / 1024),
          includedCategories: categories,
        },
      });
    } catch (e) {
      s.trace = undefined;
      traceOwner = undefined;
      throw e;
    }
    t.timer = setTimeout(
      () => {
        if (t.state !== "running") return;
        t.autoStopped = true;
        t.finishing = finishTrace(s, t);
        void t.finishing.catch(() => {});
      },
      Math.max(0, maxDurationMs - (Date.now() - t.started)),
    );
    return {
      ok: true,
      data: {
        id: t.id,
        startedAt: new Date(t.started).toISOString(),
        maxDurationMs,
        maxBytes,
        categories,
      },
    };
  }
  if (operation === "trace_stop") {
    const t = s.trace;
    if (!t) throw new Refusal("trace_not_running");
    if (t.state === "interrupted") throw new Refusal("trace_interrupted");
    t.finishing ??= finishTrace(s, t);
    const data = await t.finishing;
    s.trace = undefined;
    return { ok: true, data };
  }
  throw new Refusal("unsupported_api");
}
