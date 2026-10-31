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

  handle(event: { method: string; params: Record<string, unknown> }) {
    const p = event.params as Record<string, never>;
    const id = String(p.requestId ?? "");
    if (!id) return;
    const current = this.requests.get(id);
    switch (event.method) {
      case "Network.requestWillBeSent": {
        const request = p.request as { url?: string; method?: string };
        if (current && p.redirectResponse) {
          current.redirects++;
          current.url = String(request?.url ?? current.url).slice(0, 16384);
          return;
        }
        this.requests.set(id, {
          url: String(request?.url ?? "").slice(0, 16384),
          method: String(request?.method ?? "GET").slice(0, 32),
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
            : String(p.errorText ?? "failed").slice(0, 256);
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
