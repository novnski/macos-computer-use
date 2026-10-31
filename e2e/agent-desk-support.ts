import { setTimeout as sleep } from "node:timers/promises";
export const VENDOR = 0x1d5e;
export const PRODUCT = 0xa6d5;
export const CURSOR_LAYER = 2147483630;
export type Rect = { x: number; y: number; width: number; height: number };
export type ProbeWindow = {
  id: number;
  pid: number;
  owner: string;
  layer: number;
  bounds: Rect;
};
export type Probe = {
  displays: {
    id: number;
    bounds: Rect;
    vendor: number;
    model: number;
    main: boolean;
  }[];
  windows: ProbeWindow[];
  pointer: { x: number; y: number };
  frontmost: { pid: number; bundleId: string; name: string };
  /** Owner of the frontmost normal window on screen: the window server's front app. */
  frontWindowOwner: number;
};
export type FixtureWindow = {
  number: number;
  title: string;
  frame: Rect;
  screen: number;
  occlusionVisible: boolean;
};
export type FixtureState = {
  pid: number;
  /** NSApp.isActive: the window server made this app the active one. */
  active: boolean;
  activations: number[];
  activationAttempts: { method: string; at: number }[];
  clicks: number;
  resignations: number[];
  windows: FixtureWindow[];
  timeline: (FixtureWindow & { t: number })[];
  created: { number: number; t: number; frame: Rect }[];
  commands: unknown[];
};
export type Check = { name: string; status: string; detail?: unknown };
export async function eventually<T>(
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeout = 8000,
): Promise<{ value: T; ok: boolean; ms: number }> {
  const started = Date.now();
  let value = await read();
  while (!predicate(value) && Date.now() - started < timeout) {
    await sleep(100);
    value = await read();
  }
  return { value, ok: predicate(value), ms: Date.now() - started };
}
export const center = (r: Rect) => ({
  x: r.x + r.width / 2,
  y: r.y + r.height / 2,
});
export const inside = (r: Rect, area: Rect) => {
  const c = center(r);
  return (
    c.x >= area.x &&
    c.x < area.x + area.width &&
    c.y >= area.y &&
    c.y < area.y + area.height
  );
};
export const same = (a?: Rect, b?: Rect, tolerance = 1) =>
  !!a &&
  !!b &&
  Math.abs(a.x - b.x) <= tolerance &&
  Math.abs(a.y - b.y) <= tolerance &&
  Math.abs(a.width - b.width) <= tolerance &&
  Math.abs(a.height - b.height) <= tolerance;
export function moved(before: Probe, after: Probe, excludePids: Set<number>) {
  return changed(before, after, excludePids).filter((w) => !nudged(w));
}
export function resizedInPlace(
  before: Probe,
  after: Probe,
  excludePids: Set<number>,
) {
  return changed(before, after, excludePids).filter(nudged);
}
export function nudged(w: { before: Rect; after: Rect }) {
  const under = (a: number, b: number) => Math.abs(b - a) < 0.02 * a;
  return (
    w.before.x === w.after.x &&
    w.before.y === w.after.y &&
    under(w.before.width, w.after.width) &&
    under(w.before.height, w.after.height)
  );
}
export function changed(before: Probe, after: Probe, excludePids: Set<number>) {
  const later = new Map(after.windows.map((w) => [w.id, w]));
  return before.windows
    .filter(
      (w) =>
        !excludePids.has(w.pid) &&
        !(w.owner === "Window Server" && w.layer >= CURSOR_LAYER) &&
        // Remote view services (ThemeWidgetControlViewService, CursorUIViewService) draw parts of
        // another app's UI; their frames follow the host's layout, not windows the user arranged.
        !w.owner.endsWith("ViewService") &&
        // A zero-size window had not been laid out yet (an alert appearing), not moved.
        w.bounds.width > 0 &&
        w.bounds.height > 0,
    )
    .flatMap((w) => {
      const next = later.get(w.id);
      return next && !same(w.bounds, next.bounds, 0)
        ? [
            {
              id: w.id,
              owner: w.owner,
              layer: w.layer,
              before: w.bounds,
              after: next.bounds,
            },
          ]
        : [];
    });
}
export const systemAlert = (front: { bundleId: string }) =>
  [
    "com.apple.UserNotificationCenter",
    "com.apple.CoreServicesUIAgent",
  ].includes(front.bundleId);
export const deskDisplays = (snapshot: Probe) =>
  snapshot.displays.filter((d) => d.vendor === VENDOR && d.model === PRODUCT);
export const windowById = (snapshot: Probe, id: number) =>
  snapshot.windows.find((w) => w.id === id);
export type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string };
};
export type DeskEvent = { type: string; pid?: number } & Record<
  string,
  unknown
>;
export type GuardStatus = {
  active: boolean;
  sessions: number;
  targets: {
    bundleId: string;
    pids: number[];
    inFlight: boolean;
    agentCausal: boolean;
  }[];
  previousApp?: { pid: number; bundleId: string };
  counts: Record<string, number>;
};
export const causal = (status: GuardStatus, id: string) =>
  status.targets.find((t) => t.bundleId === id)?.agentCausal;
