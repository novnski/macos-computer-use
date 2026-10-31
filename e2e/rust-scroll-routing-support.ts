import type { ChildProcessWithoutNullStreams } from "node:child_process";
export const bundleId = "dev.novnski.macos-computer-use.fixture.scroll-routing";
export type Point = { x: number; y: number };
export type PointerEvent = {
  kind: string;
  type?: string;
  eventPoint?: Point;
  windowId?: number;
  handlingWindowId?: number;
  targetPid?: number;
  sourcePid?: number;
  scrollingDeltaX?: number;
  scrollingDeltaY?: number;
  continuous?: boolean;
  active?: boolean;
  hardwarePointer?: Point;
  axis?: "vertical" | "horizontal";
  value?: number;
  mode?: string;
  x?: number;
  y?: number;
};
export type FixtureState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
  hardwarePointer: Point;
  clearGeneration: number;
  mode: string;
  scrollX: number;
  scrollY: number;
};
export type Observation = {
  observationId: string;
  elements: {
    id: string;
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
export type ScrollResult = {
  action: string;
  dispatched: boolean;
  observationId?: string;
  pointerRoute?: {
    route: "pid" | "foreground_session";
    windowId: number;
    point: Point;
    hardwarePointerMoved: boolean;
    previousPointer?: Point;
    pointerRestored?: boolean;
  };
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    restored: boolean;
  };
  scroll?: {
    direction: "up" | "down" | "left" | "right";
    amount: number;
    deltaX: number;
    deltaY: number;
    route?: "wheel_event" | "scroll_bar";
    effectDirection?: "requested" | "opposite" | "none" | "unverified";
    wheel?: "ignored" | "opposite";
    fallbackApplied?: boolean;
    axis?: {
      available: boolean;
      settable: boolean;
      beforeValue?: number;
      afterValue?: number;
      range?: number;
    };
    wheelInversion: {
      inverted: boolean;
      source: "override" | "measured" | "preference";
      naturalScrolling: boolean;
    };
  };
};
export type OperatorStatus = { foregroundPolicy?: { mode?: string } };
export const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(25);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}
export const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
export const resultText = (result: {
  content: { type: string; text?: string }[];
}) => result.content.find((item) => item.type === "text")?.text ?? "";
export const distance = (left: Point, right: Point) =>
  Math.hypot(left.x - right.x, left.y - right.y);
