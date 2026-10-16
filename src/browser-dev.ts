import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { CdpEvent, TabCdpClient } from "./browser-cdp.js";
import { artifactDirectory } from "./browser-snapshot.js";

/** Lends the tab's extra CDP client; every acquire is paired with exactly one release. */
export type RawClient = {
  acquire(): Promise<TabCdpClient>;
  release(): Promise<void>;
};

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}
const integer = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
) => {
  const result = value === undefined ? fallback : value;
  if (
    typeof result !== "number" ||
    !Number.isInteger(result) ||
    result < min ||
    result > max
  )
    throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  return result;
};

/** Origin and path only: query strings and fragments often carry tokens. */
export function displayUrl(url: string) {
  if (url.startsWith("data:"))
    return `${url.slice(0, url.indexOf(",") + 1 || 30)}…`;
  try {
    const parsed = new URL(url);
    const text = `${parsed.origin}${parsed.pathname}${parsed.search ? "?…" : ""}`;
    return text.length > 160 ? `${text.slice(0, 159)}…` : text;
  } catch {
    return url.slice(0, 160);
  }
}

type Request = {
  url: string;
  method: string;
  type?: string;
  status?: number;
  start: number;
  end?: number;
  bytes?: number;
  failure?: string;
  cached?: boolean;
  redirects: number;
};

/** Network domain events of one tab, bounded to `limit` requests (oldest dropped and counted). */
export class NetworkCapture {
  private readonly requests = new Map<string, Request>();
  dropped = 0;
  interrupted?: string;
  readonly startedAt = Date.now();
  constructor(private readonly limit = 2000) {}

  handle(event: CdpEvent) {
    const p = event.params as Record<string, never>;
    const id = String(p.requestId ?? "");
    if (!id) return;
    const current = this.requests.get(id);
    switch (event.method) {
      case "Network.requestWillBeSent": {
        const request = p.request as { url?: string; method?: string };
        if (current && p.redirectResponse) {
          current.redirects++;
          current.url = String(request?.url ?? current.url);
          return;
        }
        this.requests.set(id, {
          url: String(request?.url ?? ""),
          method: String(request?.method ?? "GET"),
          type: p.type ? String(p.type) : undefined,
          start: Number(p.timestamp ?? 0),
          redirects: 0,
        });
        if (this.requests.size > this.limit) {
          this.requests.delete(this.requests.keys().next().value as string);
          this.dropped++;
        }
        return;
      }
      case "Network.responseReceived": {
        if (!current) return;
        const response = p.response as {
          status?: number;
          fromDiskCache?: boolean;
          fromPrefetchCache?: boolean;
          fromServiceWorker?: boolean;
        };
        current.status = Number(response?.status ?? 0) || undefined;
        current.cached = Boolean(
          response?.fromDiskCache ||
            response?.fromPrefetchCache ||
            response?.fromServiceWorker,
        );
        if (p.type) current.type = String(p.type);
        return;
      }
      case "Network.loadingFinished":
        if (!current) return;
        current.end = Number(p.timestamp ?? current.start);
        current.bytes = Number(p.encodedDataLength ?? 0);
        return;
      case "Network.loadingFailed":
        if (!current) return;
        current.end = Number(p.timestamp ?? current.start);
        current.failure = p.blockedReason
          ? `blocked:${String(p.blockedReason)}`
          : p.canceled
            ? "canceled"
            : String(p.errorText ?? "failed");
        return;
    }
  }

  summary(options: { slowest?: number; failed?: number } = {}) {
    const slowestCount = integer(options.slowest, 5, 0, 50, "slowest");
    const failedCount = integer(options.failed, 10, 0, 100, "failed");
    const all = [...this.requests.values()];
    const finished = all.filter((request) => request.end !== undefined);
    const failed = all.filter(
      (request) =>
        request.failure !== undefined || (request.status ?? 0) >= 400,
    );
    const describe = (request: Request) => ({
      method: request.method,
      url: displayUrl(request.url),
      ...(request.type ? { type: request.type } : {}),
      ...(request.status ? { status: request.status } : {}),
      ...(request.end !== undefined
        ? {
            durationMs: Math.round((request.end - request.start) * 10000) / 10,
          }
        : {}),
      ...(request.bytes !== undefined ? { bytes: request.bytes } : {}),
      ...(request.failure ? { failure: request.failure } : {}),
      ...(request.redirects ? { redirects: request.redirects } : {}),
      ...(request.cached ? { cached: true } : {}),
    });
    return {
      requests: all.length,
      finished: finished.length,
      pending: all.length - finished.length,
      failedCount: failed.length,
      bytes: finished.reduce((sum, request) => sum + (request.bytes ?? 0), 0),
      dropped: this.dropped,
      ...(this.interrupted ? { interrupted: this.interrupted } : {}),
      slowest: finished
        .filter((request) => request.failure === undefined)
        .sort((a, b) => (b.end ?? 0) - b.start - ((a.end ?? 0) - a.start))
        .slice(0, slowestCount)
        .map(describe),
      failed: failed.slice(0, failedCount).map(describe),
    };
  }
}

const defaultCategories = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "loading",
  "blink.user_timing",
  "toplevel",
  "v8.execute",
  "latencyInfo",
];

type TraceResult = {
  id: string;
  path: string;
  summaryPath: string;
  bytes: number;
  sha256: string;
  durationMs: number;
  truncated: boolean;
  bufferFull: boolean;
  dataLoss: boolean;
  autoStopped: boolean;
  summary: Awaited<ReturnType<typeof summarizeTrace>>;
  network: ReturnType<NetworkCapture["summary"]>;
};

/** Performance traces (CDP Tracing, streamed to a local file) and network summaries for a tab. */
export class TabDevTools {
  private trace?: {
    id: string;
    state: "running" | "stopping" | "done" | "interrupted";
    client: TabCdpClient;
    network: NetworkCapture;
    directory: string;
    started: number;
    maxBytes: number;
    bufferFull: boolean;
    autoStopped: boolean;
    timer?: ReturnType<typeof setTimeout>;
    stopping?: Promise<TraceResult>;
    result?: TraceResult;
    reason?: string;
    detach: () => void;
  };
  private network?: {
    capture: NetworkCapture;
    detach: () => void;
  };
  readonly api;

  constructor(
    private readonly raw: RawClient,
    private readonly run: <T>(action: () => Promise<T>) => Promise<T>,
    private readonly tabId: string,
  ) {
    this.api = {
      trace: {
        start: (options?: {
          maxDurationMs?: number;
          maxBytes?: number;
          categories?: string[];
        }) => this.run(() => this.startTrace(options ?? {})),
        stop: () => this.run(() => this.stopTrace()),
        status: async () => this.traceStatus(),
      },
      network: {
        start: (options?: { maxRequests?: number }) =>
          this.run(() => this.startNetwork(options ?? {})),
        summary: async (options?: { slowest?: number; failed?: number }) => {
          if (!this.network)
            fail("network_not_running", "call tab.dev.network.start() first");
          return this.network.capture.summary(options);
        },
        stop: (options?: { slowest?: number; failed?: number }) =>
          this.run(() => this.stopNetwork(options ?? {})),
      },
    };
  }

  private traceStatus() {
    const trace = this.trace;
    if (!trace) return { state: "idle" as const };
    return {
      state: trace.state,
      id: trace.id,
      elapsedMs: Date.now() - trace.started,
      ...(trace.reason ? { reason: trace.reason } : {}),
      ...(trace.result ? { path: trace.result.path } : {}),
    };
  }

  private async startTrace(options: {
    maxDurationMs?: number;
    maxBytes?: number;
    categories?: string[];
  }) {
    const maxDurationMs = integer(
      options.maxDurationMs,
      30000,
      1000,
      120000,
      "maxDurationMs",
    );
    const maxBytes = integer(
      options.maxBytes,
      64 * 1024 * 1024,
      1024 * 1024,
      256 * 1024 * 1024,
      "maxBytes",
    );
    const categories = options.categories ?? defaultCategories;
    if (
      !Array.isArray(categories) ||
      !categories.length ||
      categories.length > 50 ||
      !categories.every(
        (item) => typeof item === "string" && /^[\w.,:*-]{1,100}$/.test(item),
      )
    )
      throw new TypeError("categories must be 1 to 50 trace category names");
    if (this.trace?.state === "running" || this.trace?.state === "stopping")
      fail(
        "trace_already_running",
        `a trace (${this.trace.id}) is already recording this tab; call tab.dev.trace.stop()`,
      );
    const client = await this.raw.acquire();
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-tab${this.tabId}-${randomUUID().slice(0, 8)}`;
    const network = new NetworkCapture();
    const trace: NonNullable<TabDevTools["trace"]> = {
      id,
      state: "running",
      client,
      network,
      directory: resolve(artifactDirectory("traces"), id),
      started: Date.now(),
      maxBytes,
      bufferFull: false,
      autoStopped: false,
      detach: () => {},
    };
    const off = client.on((event) => {
      network.handle(event);
      if (
        event.method === "Tracing.bufferUsage" &&
        Number(event.params.percentFull ?? 0) >= 0.99
      )
        trace.bufferFull = true;
    });
    const offClose = client.onClose((reason) => {
      if (trace.state !== "running" && trace.state !== "stopping") return;
      trace.state = "interrupted";
      trace.reason = reason;
      clearTimeout(trace.timer);
      void rm(trace.directory, { recursive: true, force: true });
      trace.detach();
    });
    let released = false;
    trace.detach = () => {
      off();
      offClose();
      if (!released) {
        released = true;
        void this.raw.release();
      }
    };
    this.trace = trace;
    try {
      await client.send("Network.enable").catch(() => {});
      await client.send("Tracing.start", {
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      trace.state = "done";
      this.trace = undefined;
      trace.detach();
      if (/already|in progress|busy/i.test(message))
        fail(
          "trace_busy",
          `Chrome is already tracing (another trace or DevTools recording owns the browser's tracing session): ${message}`,
        );
      throw error;
    }
    trace.timer = setTimeout(() => {
      if (trace.state !== "running") return;
      trace.autoStopped = true;
      trace.stopping = this.finishTrace(trace);
      trace.stopping.catch(() => {});
    }, maxDurationMs);
    return {
      id,
      startedAt: new Date(trace.started).toISOString(),
      maxDurationMs,
      maxBytes,
      categories,
    };
  }

  private async stopTrace(): Promise<TraceResult> {
    const trace = this.trace;
    if (!trace) fail("trace_not_running", "no trace was started on this tab");
    if (trace.state === "interrupted") {
      this.trace = undefined;
      fail(
        "trace_interrupted",
        `the trace ended early (${trace.reason}): computer use was paused or stopped, the browser helper restarted or the tab closed. The partial trace was deleted.`,
      );
    }
    if (trace.state === "running") trace.stopping = this.finishTrace(trace);
    try {
      const result = await (trace.stopping as Promise<TraceResult>);
      return result;
    } finally {
      if (this.trace === trace) this.trace = undefined;
    }
  }

  private async finishTrace(trace: NonNullable<TabDevTools["trace"]>) {
    trace.state = "stopping";
    clearTimeout(trace.timer);
    const { client } = trace;
    try {
      const complete = new Promise<Record<string, unknown>>((done, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Chrome did not finish the trace in 30 s")),
          30000,
        );
        const off = client.on((event) => {
          if (event.method !== "Tracing.tracingComplete") return;
          clearTimeout(timer);
          off();
          done(event.params);
        });
        client.onClose((reason) => {
          clearTimeout(timer);
          reject(new Error(reason));
        });
      });
      await client.send("Tracing.end");
      const params = await complete;
      const stream = String(params.stream ?? "");
      if (!stream) throw new Error("Chrome returned no trace stream");
      await mkdir(trace.directory, { recursive: true });
      const path = resolve(trace.directory, "trace.json");
      const handle = await open(`${path}.partial`, "wx", 0o600);
      const hash = createHash("sha256");
      let bytes = 0;
      let truncated = false;
      try {
        for (;;) {
          const chunk = await client.send(
            "IO.read",
            { handle: stream, size: 1024 * 1024 },
            30000,
          );
          let data = chunk.base64Encoded
            ? Buffer.from(String(chunk.data ?? ""), "base64")
            : Buffer.from(String(chunk.data ?? ""));
          if (bytes + data.length > trace.maxBytes) {
            data = data.subarray(0, trace.maxBytes - bytes);
            truncated = true;
          }
          await handle.write(data);
          hash.update(data);
          bytes += data.length;
          if (chunk.eof || truncated) break;
        }
      } finally {
        await handle.close();
        await client.send("IO.close", { handle: stream }).catch(() => {});
      }
      await rename(`${path}.partial`, path);
      const summary = await summarizeTrace(path);
      const result: TraceResult = {
        id: trace.id,
        path,
        summaryPath: resolve(trace.directory, "summary.json"),
        bytes,
        sha256: hash.digest("hex"),
        durationMs: Date.now() - trace.started,
        truncated,
        bufferFull: trace.bufferFull,
        dataLoss: params.dataLossOccurred === true,
        autoStopped: trace.autoStopped,
        summary,
        network: trace.network.summary(),
      };
      await writeFile(result.summaryPath, JSON.stringify(result, null, 2), {
        mode: 0o600,
      });
      trace.state = "done";
      trace.result = result;
      return result;
    } catch (error) {
      if (client.closed || (trace.state as string) === "interrupted") {
        trace.state = "interrupted";
        trace.reason ??= client.closed;
        await rm(trace.directory, { recursive: true, force: true });
        fail(
          "trace_interrupted",
          `the trace ended early (${trace.reason}); the partial trace was deleted.`,
        );
      }
      trace.state = "done";
      await rm(trace.directory, { recursive: true, force: true });
      throw error;
    } finally {
      trace.detach();
    }
  }

  private async startNetwork(options: { maxRequests?: number }) {
    const limit = integer(options.maxRequests, 2000, 1, 2000, "maxRequests");
    if (this.network)
      fail(
        "network_already_running",
        "network capture is already running on this tab; call tab.dev.network.stop()",
      );
    const client = await this.raw.acquire();
    const capture = new NetworkCapture(limit);
    const off = client.on((event) => capture.handle(event));
    const offClose = client.onClose((reason) => {
      capture.interrupted = reason;
      detach();
    });
    let released = false;
    const detach = () => {
      off();
      offClose();
      if (!released) {
        released = true;
        void this.raw.release();
      }
    };
    this.network = { capture, detach };
    try {
      await client.send("Network.enable");
    } catch (error) {
      this.network = undefined;
      detach();
      throw error;
    }
    return {
      startedAt: new Date(capture.startedAt).toISOString(),
      maxRequests: limit,
    };
  }

  private async stopNetwork(options: { slowest?: number; failed?: number }) {
    const network = this.network;
    if (!network)
      fail("network_not_running", "call tab.dev.network.start() first");
    this.network = undefined;
    network.detach();
    return network.capture.summary(options);
  }

  /** Stops everything without saving (runtime shutdown). */
  async dispose() {
    this.network?.detach();
    this.network = undefined;
    const trace = this.trace;
    if (trace && (trace.state === "running" || trace.state === "stopping")) {
      clearTimeout(trace.timer);
      await trace.client.send("Tracing.end").catch(() => {});
      trace.state = "interrupted";
      trace.reason = "disposed";
      await rm(trace.directory, { recursive: true, force: true });
      trace.detach();
    }
  }
}

type TraceEvent = {
  name?: string;
  ph?: string;
  pid?: number;
  tid?: number;
  ts?: number;
  dur?: number;
  args?: {
    name?: string;
    frame?: string;
    data?: Record<string, unknown>;
  };
};

/**
 * Compact summary from the saved trace, read line by line (Chrome writes one event per line, so a
 * truncated file still parses up to its last complete event).
 */
export async function summarizeTrace(path: string) {
  const threads = new Map<string, string>();
  const rendererPids = new Set<number>();
  let mainFrame = "";
  let mainUrl = "";
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  const tasks: { pid: number; tid: number; ts: number; dur: number }[] = [];
  const navigations = new Map<string, { ts: number; url: string }>();
  const fcp = new Map<string, number>();
  const lcp = new Map<
    string,
    { ts: number; size: number; type: string; node: string; index: number }
  >();
  const shifts: { ts: number; value: number }[] = [];
  const lines = createInterface({ input: createReadStream(path) });
  for await (const raw of lines) {
    const line = raw.trim().replace(/,$/, "");
    if (!line.startsWith("{") || line.startsWith('{"traceEvents"')) continue;
    let event: TraceEvent;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const data = event.args?.data ?? {};
    if (event.ts && event.ph !== "M") {
      first = Math.min(first, event.ts);
      last = Math.max(last, event.ts + (event.dur ?? 0));
    }
    switch (event.name) {
      case "thread_name":
        threads.set(
          `${event.pid}:${event.tid}`,
          String(event.args?.name ?? ""),
        );
        break;
      case "TracingStartedInBrowser":
      case "FrameCommittedInBrowser": {
        const frames =
          event.name === "TracingStartedInBrowser"
            ? ((data.frames as Record<string, unknown>[] | undefined) ?? [])
            : [data];
        for (const frame of frames)
          if (
            frame.isOutermostMainFrame &&
            frame.isInPrimaryMainFrame !== false
          ) {
            mainFrame = String(frame.frame ?? mainFrame);
            if (typeof frame.url === "string" && frame.url) mainUrl = frame.url;
            if (typeof frame.processId === "number")
              rendererPids.add(frame.processId);
          }
        break;
      }
      case "RunTask":
        if ((event.dur ?? 0) >= 50000 && event.ph === "X")
          tasks.push({
            pid: event.pid ?? 0,
            tid: event.tid ?? 0,
            ts: event.ts ?? 0,
            dur: event.dur ?? 0,
          });
        break;
      case "navigationStart":
        if (
          data.isOutermostMainFrame &&
          data.isLoadingMainFrame &&
          /^https?:/.test(String(data.documentLoaderURL ?? ""))
        )
          navigations.set(String(data.navigationId), {
            ts: event.ts ?? 0,
            url: String(data.documentLoaderURL),
          });
        break;
      case "firstContentfulPaint":
        if (event.args?.frame === mainFrame || !mainFrame)
          fcp.set(String(data.navigationId), event.ts ?? 0);
        break;
      case "largestContentfulPaint::Candidate": {
        if (!data.isOutermostMainFrame) break;
        const id = String(data.navigationId);
        const index = Number(data.candidateIndex ?? 0);
        if ((lcp.get(id)?.index ?? -1) <= index)
          lcp.set(id, {
            ts: event.ts ?? 0,
            size: Number(data.size ?? 0),
            type: String(data.type ?? ""),
            node: String(data.nodeName ?? ""),
            index,
          });
        break;
      }
      case "LayoutShift": {
        const isMain =
          data.is_main_frame === true ||
          (mainFrame && event.args?.frame === mainFrame);
        if (!isMain || data.had_recent_input) break;
        const value = Number(data.weighted_score_delta ?? data.score ?? 0);
        if (value > 0) shifts.push({ ts: event.ts ?? 0, value });
        break;
      }
    }
  }
  const mainThreads = new Set(
    [...threads]
      .filter(
        ([key, name]) =>
          name === "CrRendererMain" &&
          (!rendererPids.size || rendererPids.has(Number(key.split(":")[0]))),
      )
      .map(([key]) => key),
  );
  const long = tasks
    .filter((task) => mainThreads.has(`${task.pid}:${task.tid}`))
    .sort((a, b) => b.dur - a.dur);
  const start = Number.isFinite(first) ? first : 0;
  const ms = (value: number) => Math.round(value / 100) / 10;
  const navigationList = [...navigations]
    .sort((a, b) => a[1].ts - b[1].ts)
    .map(([id, nav]) => {
      const candidate = lcp.get(id);
      const paint = fcp.get(id);
      return {
        url: displayUrl(nav.url),
        startMs: ms(nav.ts - start),
        fcpMs: paint !== undefined ? ms(paint - nav.ts) : null,
        lcp: candidate
          ? {
              ms: ms(candidate.ts - nav.ts),
              size: candidate.size,
              type: candidate.type,
              element: candidate.node.slice(0, 60),
            }
          : null,
      };
    });
  // CLS: the largest session window (shifts less than 1 s apart, window at most 5 s).
  let cls = 0;
  let window = 0;
  let windowStart = 0;
  let previous = 0;
  for (const shift of shifts.sort((a, b) => a.ts - b.ts)) {
    if (
      !window ||
      shift.ts - previous > 1_000_000 ||
      shift.ts - windowStart > 5_000_000
    ) {
      window = 0;
      windowStart = shift.ts;
    }
    window += shift.value;
    previous = shift.ts;
    cls = Math.max(cls, window);
  }
  const lastNavigation = navigationList.at(-1);
  return {
    durationMs: ms(last - start),
    mainFrameUrl: mainUrl ? displayUrl(mainUrl) : null,
    navigations: navigationList.slice(-5),
    lcp: lastNavigation?.lcp ?? null,
    ...(lastNavigation?.lcp
      ? {}
      : {
          lcpReason: lastNavigation
            ? "no LCP candidate was reported for the last navigation"
            : "no main-frame navigation during the trace (reload or navigate while tracing to measure LCP)",
        }),
    cls: shifts.length
      ? { value: Math.round(cls * 10000) / 10000, shifts: shifts.length }
      : null,
    ...(shifts.length
      ? {}
      : { clsReason: "no layout shifts during the trace" }),
    longTasks: {
      count: long.length,
      blockingTimeMs: ms(long.reduce((sum, task) => sum + task.dur - 50000, 0)),
      longestMs: long.length ? ms(long[0].dur) : 0,
      top: long.slice(0, 5).map((task) => ({
        startMs: ms(task.ts - start),
        durationMs: ms(task.dur),
      })),
    },
  };
}
