import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type {
  Element,
  FixtureState,
  Observation,
  Reply,
} from "./native-actions-support.js";
import { signForTests } from "./sign.js";

export type TreeElement = Element & {
  parent?: string;
  enabled?: boolean;
  childCount?: number;
};
export type FullObservation = Omit<Observation, "elements"> & {
  app?: { pid?: number };
  elements: TreeElement[];
  windows?: {
    windowId: number;
    title: string;
    onScreen: boolean;
    match: string;
    bounds: WindowBounds;
  }[];
  truncated?: boolean;
  truncatedByTime?: boolean;
  appUnresponsive?: unknown;
  intervention?: { requiresRequery?: boolean };
};
type WindowBounds = { X: number; Y: number; Width: number; Height: number };
type WindowServerWindow = {
  ownerPid: number;
  windowId: number;
  layer: number;
  title: string | null;
  bounds: WindowBounds;
};
type WindowServerRead = {
  ok: boolean;
  ownerPid: number;
  source: string;
  windows: WindowServerWindow[];
};
export type Attempt = {
  before?: FixtureState;
  after?: FixtureState;
  windowServerBefore?: WindowServerRead;
  windowServerAfter?: WindowServerRead;
  observation?: FullObservation;
  error?: unknown;
  reason: string;
};
type Context = {
  state: typeof import("./native-actions.js").state;
  client: typeof import("./native-actions.js").client;
  dir: typeof import("./native-actions.js").dir;
};

export function inTree(
  element: TreeElement,
  root: TreeElement,
  elements: TreeElement[],
) {
  const byId = new Map(elements.map((value) => [value.elementId, value]));
  const visited = new Set<string>();
  let current: TreeElement | undefined = element;
  while (current && !visited.has(current.elementId)) {
    if (current.elementId === root.elementId) return true;
    visited.add(current.elementId);
    current = current.parent ? byId.get(current.parent) : undefined;
  }
  return false;
}

function buildProbe(directory: string) {
  const root = resolve(import.meta.dir, "..");
  const binary = resolve(directory, "case35-windowserver-probe");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "CoreGraphics",
      "e2e/native-actions-case-35-window-probe.swift",
      "-o",
      binary,
    ],
    { cwd: root, stdio: "pipe", timeout: 30_000 },
  );
  signForTests(binary);
  return binary;
}

function readWindowServer(binary: string, pid: number): WindowServerRead {
  const text = execFileSync(binary, [String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
    maxBuffer: 1_000_000,
  });
  const result = JSON.parse(text) as WindowServerRead;
  if (
    result.ok !== true ||
    result.ownerPid !== pid ||
    result.source !== "CGWindowListCopyWindowInfo.optionOnScreenOnly" ||
    !Array.isArray(result.windows)
  )
    throw new Error("WindowServer probe returned an invalid owner-bound read");
  return result;
}

function sameBounds(a: WindowBounds | undefined, b: WindowBounds | undefined) {
  return (
    !!a &&
    !!b &&
    [a.X, a.Y, a.Width, a.Height, b.X, b.Y, b.Width, b.Height].every(
      Number.isFinite,
    ) &&
    a.Width > 0 &&
    a.Height > 0 &&
    a.X === b.X &&
    a.Y === b.Y &&
    a.Width === b.Width &&
    a.Height === b.Height
  );
}

function readyTarget(
  before: FixtureState,
  after: FixtureState,
  windowServerBefore: WindowServerRead,
  windowServerAfter: WindowServerRead,
  observation: FullObservation,
) {
  if (
    before.pid <= 0 ||
    before.pid !== after.pid ||
    before.formWindow !== true ||
    after.formWindow !== true ||
    before.detailsSheet !== false ||
    after.detailsSheet !== false ||
    before.events.filter((event) => event.kind === "details_opened").length !==
      after.events.filter((event) => event.kind === "details_opened").length
  )
    return { reason: "fixture form state is not stable" };
  const formWindows = (read: WindowServerRead) =>
    read.windows.filter(
      (window) =>
        window.ownerPid === before.pid &&
        window.layer === 0 &&
        window.title === "Long Form" &&
        Number.isSafeInteger(window.windowId) &&
        window.windowId > 0,
    );
  const first = formWindows(windowServerBefore);
  const second = formWindows(windowServerAfter);
  if (
    first.length !== 1 ||
    second.length !== 1 ||
    first[0].windowId !== second[0].windowId ||
    !sameBounds(first[0].bounds, second[0].bounds)
  )
    return {
      reason:
        "WindowServer did not report one stable on-screen Long Form window for the fixture PID",
    };
  const formWindow = second[0];
  if (
    observation.app?.pid !== before.pid ||
    observation.truncated !== false ||
    observation.truncatedByTime === true ||
    observation.appUnresponsive != null ||
    observation.intervention?.requiresRequery === true ||
    !Array.isArray(observation.elements) ||
    !Array.isArray(observation.windows)
  )
    return { reason: "observation is not complete and owned by the fixture" };
  const mapped = observation.windows.filter(
    (window) => window.windowId === formWindow.windowId,
  );
  if (
    mapped.length !== 1 ||
    mapped[0].title !== "Long Form" ||
    mapped[0].onScreen !== true ||
    mapped[0].match !== "window_id" ||
    !sameBounds(mapped[0].bounds, formWindow.bounds)
  )
    return { reason: "form has no exact owner-bound window mapping" };
  const roots = observation.elements.filter(
    (element) => element.role === "AXWindow" && element.title === "Long Form",
  );
  if (roots.length !== 1) return { reason: "form AX window is not unique" };
  const root = roots[0];
  const subtree = observation.elements.filter((element) =>
    inTree(element, root, observation.elements),
  );
  if (
    subtree.some(
      (element) =>
        typeof element.childCount === "number" &&
        subtree.filter((child) => child.parent === element.elementId).length !==
          element.childCount,
    )
  )
    return { reason: "form AX subtree is incomplete" };
  for (let row = 1; row <= 45; row++) {
    if (
      subtree.filter(
        (element) =>
          element.role === "AXStaticText" &&
          element.value === `Form row ${row}`,
      ).length !== 1
    )
      return { reason: `form row ${row} is missing or duplicated` };
  }
  const targets = subtree.filter(
    (element) =>
      element.role === "AXButton" && element.title === "Open Details",
  );
  if (
    targets.length !== 1 ||
    targets[0].enabled !== true ||
    !targets[0].actions.includes("AXPress") ||
    !targets[0].bounds ||
    targets[0].bounds.width <= 0 ||
    targets[0].bounds.height <= 0
  )
    return { reason: "form button is not a unique enabled AXPress target" };
  return { target: targets[0], formWindow };
}

export async function waitForForm(context: Context, attempts: Attempt[]) {
  // This helper is compiled only by the VM E2E. It performs no AX action or activation.
  const probe = buildProbe(context.dir);
  const deadline = Date.now() + 10_000;
  let previous: string | undefined;
  while (Date.now() < deadline) {
    const attempt: Attempt = { reason: "read failed" };
    try {
      attempt.before = await context.state();
      attempt.windowServerBefore = readWindowServer(probe, attempt.before.pid);
      const raw = await context.client.callTool({
        name: "macos_observe",
        arguments: {
          app: String(attempt.before.pid),
          format: "json",
          limit: 1200,
          depth: 30,
        },
      });
      const reply = raw.structuredContent as Reply;
      attempt.windowServerAfter = readWindowServer(probe, attempt.before.pid);
      attempt.after = await context.state();
      if (raw.isError || reply?.ok !== true || !reply.data) {
        attempt.error = reply?.error ?? "observe returned no structured data";
        previous = undefined;
      } else {
        const observation = reply.data as unknown as FullObservation;
        attempt.observation = observation;
        const readiness = readyTarget(
          attempt.before,
          attempt.after,
          attempt.windowServerBefore,
          attempt.windowServerAfter,
          observation,
        );
        attempt.reason =
          readiness.reason ?? "waiting for a second identical complete read";
        if (readiness.target && readiness.formWindow) {
          const signature = JSON.stringify({
            pid: attempt.after.pid,
            formWindow: readiness.formWindow,
            windows: observation.windows,
            elements: observation.elements,
          });
          if (previous === signature) {
            attempt.reason = "ready: two identical complete reads";
            attempts.push(attempt);
            return {
              fixture: attempt.after,
              formWindow: readiness.formWindow,
              formWindowSource: attempt.windowServerAfter.source,
              observation,
              target: readiness.target,
            };
          }
          previous = signature;
        } else {
          previous = undefined;
        }
      }
    } catch (error) {
      attempt.error = String(error);
      previous = undefined;
    }
    attempts.push(attempt);
    await Bun.sleep(100);
  }
  throw new Error(
    "case35 form did not reach two stable, complete, owner-bound reads",
  );
}
