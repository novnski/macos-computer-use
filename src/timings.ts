import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/server";

/**
 * Opt-in per-phase timings (MACOS_COMPUTER_USE_TIMINGS=1 on the server; docs/features/batch.md).
 * Thin layers installed between the server's tool wrappers measure each wrapper's own time; native
 * requests add their round trip and the worker's phase marks. Everything goes to the result's
 * `_meta.timings`, never to content or structuredContent, so payload sizes stay comparable. Off by
 * default: no layer is installed and requests carry nothing extra.
 */
export const timingsEnabled = process.env.MACOS_COMPUTER_USE_TIMINGS === "1";
export type TimingScope = {
  layers: Record<string, number>;
  native: Record<string, unknown>[];
};
/** The timing scope of the tool call in progress (captured by NativeWorker at request time). */
export const timingScope = new AsyncLocalStorage<TimingScope>();

const round = (value: number) => Math.round(value * 10) / 10;

/**
 * Wraps every tool registered after this call. The outermost layer (installed before every other
 * wrapper) opens the scope and attaches the breakdown; inner layers record their own duration.
 */
export function installTimingLayer(
  server: McpServer,
  label: string,
  outermost = false,
): void {
  if (!timingsEnabled) return;
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  (server as unknown as { registerTool: unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) =>
    register(name, config, async (...args: unknown[]) => {
      const measure = async () => {
        const started = performance.now();
        try {
          return await handler(...args);
        } finally {
          const scope = timingScope.getStore();
          if (scope) scope.layers[label] = performance.now() - started;
        }
      };
      if (!outermost) return measure();
      const scope: TimingScope = { layers: {}, native: [] };
      const result = await timingScope.run(scope, measure);
      return withTimings(result, scope);
    });
}

function withTimings(result: unknown, scope: TimingScope): unknown {
  if (!result || typeof result !== "object") return result;
  const layers = scope.layers;
  const between = (outer: string, inner: string) =>
    layers[outer] !== undefined && layers[inner] !== undefined
      ? round(layers[outer] - layers[inner])
      : undefined;
  const timings = {
    serverMs: layers.server !== undefined ? round(layers.server) : undefined,
    // Each wrapper's own time: the layer outside it minus the layer inside it.
    shapingMs: between("server", "shaped"),
    consentAndLabelsMs: between("shaped", "consent"),
    progressMs: between("consent", "handler"),
    handlerMs: layers.handler !== undefined ? round(layers.handler) : undefined,
    // Per native request: round trip from write to reply, and the worker's own phases.
    native: scope.native,
  };
  const record = result as Record<string, unknown>;
  const meta =
    record._meta && typeof record._meta === "object"
      ? (record._meta as Record<string, unknown>)
      : {};
  return { ...record, _meta: { ...meta, timings } };
}

/** A native request's round trip and the worker's phases, in the issuing call's scope. */
export function recordNative(
  scope: TimingScope | undefined,
  method: string,
  roundTripMs: number,
  worker: unknown,
): void {
  scope?.native.push({
    method,
    roundTripMs: round(roundTripMs),
    ...(worker && typeof worker === "object" ? { worker } : {}),
  });
}
