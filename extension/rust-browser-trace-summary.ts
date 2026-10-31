import { displayUrl } from "./rust-browser-network";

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
export async function summarizeTrace(lines: AsyncIterable<string>) {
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
