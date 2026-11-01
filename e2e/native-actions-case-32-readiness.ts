// Read-only setup evidence for the owned GTK stand-in fixture, in the VM only.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type {
  Element,
  FixtureState,
  Observation,
  Reply,
} from "./native-actions.js";
import { signForTests } from "./sign.js";

type Rect = { x: number; y: number; width: number; height: number };
type CGRect = { X: number; Y: number; Width: number; Height: number };
type CGRow = {
  ownerPid: number;
  windowId: number;
  layer: number;
  bounds: CGRect;
};
type Inventory = {
  ok: boolean;
  ownerPid: number;
  onScreen: CGRow[];
  all: CGRow[];
};
type Row = Element & {
  depth?: number;
  parent?: string;
  childCount?: number;
  secure?: boolean;
};
type FullObservation = Omit<Observation, "elements"> & {
  app?: { pid?: number };
  elements: Row[];
  windows?: {
    windowId: number;
    onScreen: boolean;
    match: string;
    bounds: CGRect;
  }[];
  truncated?: boolean;
  truncatedByTime?: boolean;
  appUnresponsive?: unknown;
  intervention?: { available?: boolean; requiresRequery?: boolean };
};
export type GtkReadinessAttempt = {
  reason: string;
  fixture?: {
    pid: number;
    main: number;
    cover: number;
    clicks: number;
    active: boolean;
  };
  before?: Inventory;
  after?: Inventory;
  observation?: {
    pid?: number;
    rows: number;
    windows: number;
    truncated?: boolean;
    timedOut?: boolean;
  };
  errorCode?: string;
};
type Context = {
  client: Client;
  dir: string;
  gtk: { id: string; read: () => Promise<FixtureState> };
  center: typeof import("./native-actions.js").center;
};

function buildProbe(directory: string, label: string) {
  if (
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
      timeout: 5_000,
    }).trim() !== "1"
  ) {
    throw new Error(
      "GTK WindowServer readiness probe requires the verification VM",
    );
  }
  const binary = resolve(directory, `case32-windowserver-${label}`);
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "CoreGraphics",
      "e2e/native-actions-case-32-window-probe.swift",
      "-o",
      binary,
    ],
    { cwd: resolve(import.meta.dir, ".."), stdio: "pipe", timeout: 30_000 },
  );
  signForTests(binary);
  return binary;
}
function probe(binary: string, pid: number, timeout: number): Inventory {
  const text = execFileSync(binary, [String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: Math.max(1, Math.min(5_000, timeout)),
    maxBuffer: 1_000_000,
  });
  const result = JSON.parse(text) as Inventory;
  if (
    !result.ok ||
    result.ownerPid !== pid ||
    !Array.isArray(result.onScreen) ||
    !Array.isArray(result.all)
  )
    throw new Error(
      "WindowServer probe returned an invalid owner-bound inventory",
    );
  return result;
}
function validRect(r: CGRect | undefined): r is CGRect {
  return (
    !!r &&
    [r.X, r.Y, r.Width, r.Height].every(Number.isFinite) &&
    r.Width > 0 &&
    r.Height > 0
  );
}
function sameRect(a: CGRect, b: CGRect) {
  return (
    a.X === b.X && a.Y === b.Y && a.Width === b.Width && a.Height === b.Height
  );
}
function dimMatch(a: Rect, b: CGRect) {
  return Math.abs(a.width - b.Width) <= 2 && Math.abs(a.height - b.Height) <= 2;
}
function frameMatch(a: Rect, b: CGRect) {
  return Math.abs(a.x - b.X) <= 2 && Math.abs(a.y - b.Y) <= 2 && dimMatch(a, b);
}
function validAxRect(r: Rect | undefined): r is Rect {
  return (
    !!r &&
    [r.x, r.y, r.width, r.height].every(Number.isFinite) &&
    r.width > 0 &&
    r.height > 0
  );
}
function contains(r: CGRect, point: { x: number; y: number }) {
  return (
    point.x >= r.X &&
    point.x < r.X + r.Width &&
    point.y >= r.Y &&
    point.y < r.Y + r.Height
  );
}
function one(rows: CGRow[], id: number, pid: number) {
  const matches = rows.filter(
    (row) =>
      row.ownerPid === pid &&
      row.layer === 0 &&
      row.windowId === id &&
      validRect(row.bounds),
  );
  return matches.length === 1 ? matches[0] : undefined;
}
function sameInventory(a: Inventory, b: Inventory) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function validInventory(inventory: Inventory, pid: number) {
  const valid = (rows: CGRow[]) => {
    if (rows.length > 64) return false;
    const ids = new Set<number>();
    for (const row of rows) {
      if (
        !row ||
        row.ownerPid !== pid ||
        row.layer !== 0 ||
        !Number.isSafeInteger(row.windowId) ||
        row.windowId <= 0 ||
        ids.has(row.windowId) ||
        !validRect(row.bounds)
      )
        return false;
      ids.add(row.windowId);
    }
    return true;
  };
  return (
    valid(inventory.onScreen) &&
    valid(inventory.all) &&
    inventory.onScreen.every((row) => {
      const full = one(inventory.all, row.windowId, pid);
      return !!full && sameRect(full.bounds, row.bounds);
    })
  );
}
function clicks(state: FixtureState) {
  return state.events.filter((event) =>
    ["canvas_click", "cover_click"].includes(event.kind),
  ).length;
}
function completeTree(observation: FullObservation) {
  const rows = observation.elements;
  if (!Array.isArray(rows) || !rows.length || rows.length > 1200) return false;
  const ids = new Set<string>();
  for (const row of rows) {
    if (
      typeof row.elementId !== "string" ||
      !row.elementId ||
      ids.has(row.elementId) ||
      typeof row.role !== "string" ||
      !Array.isArray(row.actions) ||
      !Number.isSafeInteger(row.depth) ||
      !Number.isSafeInteger(row.childCount) ||
      (row.childCount ?? -1) < 0
    )
      return false;
    ids.add(row.elementId);
  }
  return rows.every(
    (row) =>
      (row.depth === 0 ? !row.parent : !!row.parent && ids.has(row.parent)) &&
      rows.filter((child) => child.parent === row.elementId).length ===
        row.childCount,
  );
}
function readiness(
  fixture: FixtureState,
  before: Inventory,
  after: Inventory,
  observation: FullObservation,
  expectedMain: number,
  expectedCover: number,
  context: Context,
) {
  const pid = Number(context.gtk.id);
  if (
    fixture.pid !== pid ||
    fixture.active !== false ||
    Number(fixture.mainWindowNumber) !== expectedMain ||
    Number(fixture.coverWindowNumber) !== expectedCover ||
    clicks(fixture) !== 0
  )
    return { reason: "fixture identity, windows or no-input state changed" };
  if (!validInventory(before, pid) || !validInventory(after, pid))
    return {
      reason: "WindowServer owner inventory is incomplete or ambiguous",
    };
  if (!sameInventory(before, after))
    return { reason: "WindowServer inventory changed during AX read" };
  const main = one(after.onScreen, expectedMain, pid);
  const cover = one(after.onScreen, expectedCover, pid);
  if (
    !main ||
    !cover ||
    expectedMain === expectedCover ||
    after.onScreen.findIndex((row) => row.windowId === expectedCover) >=
      after.onScreen.findIndex((row) => row.windowId === expectedMain)
  )
    return {
      reason:
        "both unique on-screen owner windows in cover-above-main order are required",
    };
  if (!one(after.all, expectedMain, pid) || !one(after.all, expectedCover, pid))
    return { reason: "main or cover missing from full owner inventory" };
  if (
    observation.app?.pid !== pid ||
    observation.truncated !== false ||
    observation.truncatedByTime === true ||
    observation.appUnresponsive != null ||
    observation.intervention?.available !== true ||
    observation.intervention.requiresRequery === true ||
    !completeTree(observation) ||
    !Array.isArray(observation.windows)
  )
    return { reason: "AX observation is not complete and owner-bound" };
  for (const expected of [main, cover]) {
    const matches = observation.windows.filter(
      (window) => window.windowId === expected.windowId,
    );
    if (
      matches.length !== 1 ||
      matches[0].onScreen !== true ||
      matches[0].match !== "window_id" ||
      !validRect(matches[0].bounds) ||
      !sameRect(matches[0].bounds, expected.bounds)
    )
      return {
        reason: "AX window is not uniquely matched to the on-screen owner row",
      };
  }
  const roots = observation.elements.filter(
    (row) => row.role === "AXWindow" && validAxRect(row.bounds),
  );
  for (const expected of [main, cover]) {
    let matchingRoots = roots.filter((root) =>
      frameMatch(root.bounds as Rect, expected.bounds),
    );
    if (!matchingRoots.length)
      matchingRoots = roots.filter((root) =>
        dimMatch(root.bounds as Rect, expected.bounds),
      );
    if (matchingRoots.length !== 1)
      return { reason: "AX/CG window geometry is ambiguous" };
    const axBounds = matchingRoots[0].bounds as Rect;
    let reverse = after.all.filter((row) => frameMatch(axBounds, row.bounds));
    if (!reverse.length)
      reverse = after.all.filter((row) => dimMatch(axBounds, row.bounds));
    if (reverse.length !== 1 || reverse[0].windowId !== expected.windowId)
      return { reason: "AX-to-CG reverse mapping is not unique" };
  }
  const targets = observation.elements.filter(
    (row) =>
      row.role === "AXLayoutArea" &&
      (row.description === "Canvas" || row.title === "Canvas") &&
      validAxRect(row.bounds),
  );
  if (targets.length !== 1) return { reason: "one bounded Canvas is required" };
  const target = context.center(targets[0]);
  if (!contains(main.bounds, target) || !contains(cover.bounds, target))
    return { reason: "target point is not inside both main and cover" };
  return { observation, target };
}

export async function waitForGtkReadiness(
  context: Context,
  attempts: GtkReadinessAttempt[],
  expected: FixtureState,
) {
  const pid = Number(context.gtk.id),
    main = Number(expected.mainWindowNumber),
    cover = Number(expected.coverWindowNumber);
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    expected.pid !== pid ||
    !Number.isSafeInteger(main) ||
    main <= 0 ||
    !Number.isSafeInteger(cover) ||
    cover <= 0 ||
    main === cover
  )
    throw new Error("invalid fixture window identities");
  const binary = buildProbe(context.dir, String(pid));
  const deadline = Date.now() + 10_000;
  let previous: string | undefined;
  let attemptCount = 0;
  while (Date.now() < deadline) {
    const attempt: GtkReadinessAttempt = { reason: "read failed" };
    attemptCount += 1;
    try {
      const firstFixture = await context.gtk.read();
      attempt.before = probe(binary, pid, deadline - Date.now());
      const raw = await context.client.callTool(
        {
          name: "macos_observe",
          arguments: {
            app: String(pid),
            format: "json",
            limit: 1200,
            depth: 30,
          },
        },
        { timeout: Math.max(1, Math.min(3_000, deadline - Date.now())) },
      );
      const reply = raw.structuredContent as Reply | undefined;
      attempt.after = probe(binary, pid, deadline - Date.now());
      const fixture = await context.gtk.read();
      attempt.fixture = {
        pid: fixture.pid,
        main: Number(fixture.mainWindowNumber),
        cover: Number(fixture.coverWindowNumber),
        clicks: clicks(fixture),
        active: fixture.active,
      };
      if (raw.isError || reply?.ok !== true || !reply.data) {
        attempt.reason = "AX observation refused";
        attempt.errorCode = reply?.error?.code;
        throw new Error("GTK readiness AX observation was refused");
      } else {
        const observation = reply.data as unknown as FullObservation;
        attempt.observation = {
          pid: observation.app?.pid,
          rows: observation.elements?.length ?? 0,
          windows: observation.windows?.length ?? 0,
          truncated: observation.truncated,
          timedOut: observation.truncatedByTime,
        };
        const stableFixture =
          firstFixture.pid === fixture.pid &&
          firstFixture.active === false &&
          fixture.active === false &&
          firstFixture.mainWindowNumber === fixture.mainWindowNumber &&
          firstFixture.coverWindowNumber === fixture.coverWindowNumber &&
          clicks(firstFixture) === clicks(fixture);
        const ready = stableFixture
          ? readiness(
              fixture,
              attempt.before,
              attempt.after,
              observation,
              main,
              cover,
              context,
            )
          : { reason: "fixture changed during AX read" };
        attempt.reason =
          ready.reason ??
          "waiting for second complete identical AX/WindowServer sample";
        if (ready.observation && ready.target) {
          // Compare full returned fixture rows in memory. Never write their labels, values or pixels to evidence.
          const signature = JSON.stringify({
            windows: observation.windows,
            elements: observation.elements,
            inventory: attempt.after,
          });
          if (previous === signature) {
            attempt.reason = "ready: two complete stable owner-bound samples";
            attempts.push(attempt);
            return {
              observation,
              target: ready.target,
              mainWindowNumber: main,
              attemptCount,
            };
          }
          previous = signature;
        } else previous = undefined;
      }
    } catch (error) {
      if (attempt.reason === "read failed")
        attempt.reason = "readiness probe or AX request failed";
      attempts.push(attempt);
      throw error;
    }
    attempts.push(attempt);
    if (attempts.length > 20) attempts.shift();
    await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  }
  throw new Error(
    `GTK fixture did not settle after ${attemptCount} owner-bound read-only samples`,
  );
}
