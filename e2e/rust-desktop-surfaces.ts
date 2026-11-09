// Real macOS desktop surfaces, one virtual-display cycle, JSON + independent pixel artifacts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { desktopLab, type Rect } from "./rust-desktop-lab.js";
import { verifyDesktopSpaceGuard } from "./rust-desktop-space.js";
import { data, eventually } from "./rust-system-lifecycle-helpers.js";

type Desk = {
  enabled: boolean;
  capability: { available: boolean };
  display?: { displayId: number };
  targets: { pid: number; windows: { windowId: number }[] }[];
  lastRecovery?: { completed: boolean; pending: number };
  released?: { windowId: number; restored: boolean }[];
};
type Layout = {
  displays: {
    displayId: number;
    bounds: Rect;
    visibleFrame: Rect;
    rotation: number;
    scale: number;
  }[];
  windows: { pid: number; windowId: number; bounds: Rect; displayId: number }[];
  userFocusDisplay: number;
  agentDisplay: number | null;
  spaces: { available: boolean };
  user: {
    frontmostApp: { pid: number } | null;
    focusedWindow: { windowId: number; displayId: number } | null;
    pointerDisplayId: number | null;
  };
  placement: {
    userFocusSource: string;
    reason: string;
    candidates: { displayId: number; score: number }[];
  };
};
type Listing = {
  listId: string;
  truncated: boolean;
  items: {
    itemId: string;
    title: string;
    owner: { pid: number };
    attachedMenu: { title: string; enabled: boolean }[];
  }[];
};
const deferredDesk = process.argv.includes("--deferred-agent-desk");
const lab = await desktopLab(
  deferredDesk ? "rust-desktop-agent-desk" : "rust-desktop-surfaces",
);
const passed: string[] = [];
const evidence: Record<string, unknown> = {};
const pass = (name: string) => {
  passed.push(name);
  console.log(`PASS ${name}`);
};
const desk = async (
  action: string,
  rest: Record<string, unknown> = {},
  session = "desktop-a",
) =>
  data<Desk>(
    await lab.call({ method: "agent_desk", action, ...rest }, session),
  );
const layout = async () =>
  data<Layout>(
    await lab.call({ method: "desktop_read", kind: "topology", limit: 2000 }),
  );
const placement = async (agentPids: number[]) =>
  data<Layout>(
    await lab.call({
      method: "desktop_read",
      kind: "placement",
      agent_pids: agentPids,
      limit: 2000,
    }),
  );
const near = (a: Rect, b: Rect) =>
  Object.keys(a).every(
    (key) => Math.abs(a[key as keyof Rect] - b[key as keyof Rect]) <= 2,
  );
let failure: unknown;
let fixturePid = 0;
try {
  const before = lab.probe();
  const passive = await desk("status");
  assert.equal(passive.enabled, false);
  assert.deepEqual(
    lab.probe().displays,
    before.displays,
    "passive capability never attaches a display",
  );
  evidence.passive = passive;
  pass("Agent Desk status is passive");
  const initial = await layout();
  for (const display of initial.displays) {
    assert(display.bounds.width > 0 && display.bounds.height > 0);
    assert(Number.isFinite(display.rotation));
    assert(display.scale > 0);
    const independent = before.displays.find(
      (candidate) => candidate.id === display.displayId,
    );
    assert(independent && near(independent.bounds, display.bounds));
  }
  evidence.topology = initial;
  for (const kind of ["dock", "notifications"]) {
    const result = data<{ readOnly: boolean }>(
      await lab.call({
        method: "desktop_read",
        kind,
        ...(kind === "notifications" ? { limit: 20 } : {}),
      }),
    );
    assert.equal(result.readOnly, true);
    evidence[kind] = result;
  }
  assert.equal(lab.probe().frontmost.pid, before.frontmost.pid);
  assert.deepEqual(lab.probe().pointer, before.pointer);
  pass("public topology, Dock and notifications preserve focus and pointer");
  const fixture = await lab.launchFixture();
  fixturePid = fixture.pid;
  const target = { kind: "pid", pid: fixturePid };
  const placementBefore = lab.probe();
  const initialPlacement = await placement([fixturePid]);
  assert(
    initialPlacement.windows.some(
      (window) =>
        window.pid === fixturePid &&
        window.windowId === fixture.windows[0]?.windowId,
    ),
    "placement read includes the real target fixture window",
  );
  assert(
    initialPlacement.agentDisplay === null ||
      initialPlacement.placement.candidates.some(
        (candidate) => candidate.displayId === initialPlacement.agentDisplay,
      ),
    "placement selects an actual scored background display",
  );
  assert.equal(lab.probe().frontmost.pid, placementBefore.frontmost.pid);
  assert.deepEqual(lab.probe().pointer, placementBefore.pointer);
  evidence.initialPlacement = initialPlacement;
  pass("internal placement read observes real windows without input");
  const list = async (session = "desktop-a") =>
    data<Listing>(
      await lab.call(
        {
          method: "desktop_read",
          kind: "menu_extras",
          target,
          includeMenus: true,
          limit: 20,
        },
        session,
      ),
    );
  const listing = await list();
  assert.equal(listing.truncated, false);
  const item = listing.items.find(
    (item) => item.owner.pid === fixturePid && item.title === "RustDesk",
  );
  assert(item, "real fixture status item exposed");
  assert(
    item.attachedMenu.some((row) => row.title === "Record Desktop Invocation"),
  );
  const foreign = await lab.call(
    {
      method: "desktop_action",
      listId: listing.listId,
      itemId: item.itemId,
      operation: "select",
      route: "attached_menu",
      path: ["Record Desktop Invocation"],
    },
    "desktop-b",
  );
  assert.equal(
    foreign.ok,
    false,
    "foreign session cannot use status item authority",
  );
  const selected = data<{ status: string; closed: boolean }>(
    await lab.call({
      method: "desktop_action",
      listId: listing.listId,
      itemId: item.itemId,
      operation: "select",
      route: "attached_menu",
      path: ["Record Desktop Invocation"],
    }),
  );
  assert.equal(selected.status, "dispatched");
  assert.equal(selected.closed, true);
  await eventually(
    lab.readState,
    (state) => state.invocations === 1,
    "one real menu invocation",
  );
  const replay = await lab.call({
    method: "desktop_action",
    listId: listing.listId,
    itemId: item.itemId,
    operation: "select",
    route: "attached_menu",
    path: ["Record Desktop Invocation"],
  });
  assert.equal(replay.ok, false);
  assert.equal((await lab.readState()).invocations, 1);
  evidence.menu = { listing, foreign, selected, replay };
  pass("real menu extras select once; cross-session and replay are refused");
  if (deferredDesk) {
    assert(
      passive.capability.available,
      "virtual display capability required for this acceptance suite",
    );
  } else {
    assert.equal(passive.capability.available, false);
  }
  const original = (await lab.readState()).windows[0];
  assert(original);
  const companion =
    process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND === "1"
      ? await lab.launchCompanion()
      : undefined;
  if (companion) {
    const excluded = await placement([companion.pid]);
    assert.equal(excluded.user.frontmostApp?.pid, companion.pid);
    assert.equal(
      excluded.user.focusedWindow?.windowId,
      companion.windows[0]?.windowId,
      "excluded agent window metadata stays truthful",
    );
    assert.equal(
      excluded.placement.userFocusSource,
      excluded.user.pointerDisplayId === null ? "main_display" : "pointer",
      "an excluded foreground agent cannot define the user's focus display",
    );
    if (excluded.user.pointerDisplayId !== null)
      assert.equal(excluded.userFocusDisplay, excluded.user.pointerDisplayId);
    evidence.excludedForegroundPlacement = excluded;
    pass("foreground fixture exclusion uses hardware pointer/main display");
  } else
    evidence.excludedForegroundPlacement = {
      exercised: false,
      reason: "MACOS_COMPUTER_USE_E2E_FOREGROUND=1 required",
    };
  if (!deferredDesk) {
    if (companion) {
      evidence.spaceGuard = await verifyDesktopSpaceGuard(
        lab,
        companion,
        "press",
      );
      pass(
        "foreground Space escape restores exact prior companion Space and pixels",
      );
    }
  } else {
    const persistStage = async (stage: string, snapshot = lab.probe()) => {
      await writeFile(
        resolve(lab.artifact, `stage-${stage}.json`),
        JSON.stringify(
          {
            stage,
            observedAt: new Date().toISOString(),
            monotonicMs: performance.now(),
            probe: snapshot,
          },
          null,
          2,
        ),
      );
    };
    const external = lab.probe();
    await persistStage("before-enable", external);
    const enabled = await desk("enable", { width: 1280, height: 800 });
    await persistStage("after-enable");
    assert(enabled.enabled && enabled.display?.displayId);
    const displayId = enabled.display.displayId;
    const deskPlacement = await placement([fixturePid]);
    assert.equal(deskPlacement.agentDisplay, displayId);
    assert.equal(deskPlacement.placement.reason, "agent_desk");
    evidence.deskPlacement = deskPlacement;
    await desk("move", { target, windowId: original.windowId });
    await eventually(
      lab.readState,
      (state) => state.windows[0]?.screen === displayId,
      "fixture moves onto actual virtual display",
    );
    await persistStage("after-target-move");
    const capture = data<{
      png: number[];
      captureEngine: string;
      pixelWidth: number;
      pixelHeight: number;
    }>(
      await lab.call({
        method: "capture",
        target,
        windowId: original.windowId,
      }),
    );
    const png = resolve(lab.artifact, "desk-window.png");
    await writeFile(png, Buffer.from(capture.png));
    const pixels = JSON.parse(
      execFileSync(lab.probeBinary, ["--png-stats", png, "25", "140", "76"], {
        encoding: "utf8",
      }),
    ) as { fractionNear: number };
    assert(
      pixels.fractionNear > 0.6,
      "actual Agent Desk window retains fixture green pixels",
    );
    assert.equal(capture.captureEngine, "screen_capture_kit");
    evidence.capture = { ...capture, png: "desk-window.png", pixels };
    if (companion) {
      evidence.spaceGuard = await verifyDesktopSpaceGuard(lab, companion);
      pass(
        "foreground Space escape restores exact prior companion Space and pixels",
      );
    } else
      evidence.spaceGuard = {
        exercised: false,
        reason: "MACOS_COMPUTER_USE_E2E_FOREGROUND=1 required",
      };
    await lab.command("window");
    await eventually(
      lab.readState,
      (state) =>
        state.windows.length === 2 &&
        state.windows.every((window) => window.screen === displayId),
      "new window escape guard moves both windows",
    );
    await persistStage("after-new-window-adoption");
    await desk("enable", {}, "desktop-b");
    await desk("move", { target }, "desktop-b");
    await persistStage("before-first-owner-disable");
    await desk("disable");
    await persistStage("after-first-owner-disable");
    assert(
      (await desk("status")).enabled,
      "other session retains virtual display",
    );
    assert(
      (await lab.readState()).windows.every(
        (window) => window.screen === displayId,
      ),
    );
    await persistStage("before-final-disable");
    const disabled = await desk("disable", {}, "desktop-b");
    await persistStage("after-final-disable");
    assert.equal(disabled.enabled, false);
    assert(disabled.released?.every((row) => row.restored));
    await eventually(
      lab.readState,
      (state) =>
        Boolean(
          state.windows[0] && near(state.windows[0].frame, original.frame),
        ),
      "last owner restores original frame",
    );
    await persistStage("after-target-return");
    evidence.cycle = { enabled, disabled };
    const releasedPlacement = await eventually(
      () => placement([fixturePid]),
      (state) =>
        !state.displays.some((display) => display.displayId === displayId),
      "placement read drops the released actual Agent Desk display",
    );
    await persistStage("display-offline");
    assert.notEqual(releasedPlacement.agentDisplay, displayId);
    assert.notEqual(releasedPlacement.placement.reason, "agent_desk");
    if (releasedPlacement.placement.candidates.length === 0)
      assert.equal(releasedPlacement.agentDisplay, null);
    else
      assert(
        releasedPlacement.placement.candidates.some(
          (candidate) => candidate.displayId === releasedPlacement.agentDisplay,
        ),
        "disabled Desk falls back to an actual scored display",
      );
    evidence.releasedPlacement = releasedPlacement;
    pass("placement uses actual Desk lifetime and scored fallback");
    pass(
      "real private display, pixels, new-window guard and last-owner restore",
    );
    const after = lab.probe();
    await persistStage("after-cycle", after);
    assert.equal(after.frontmost.pid, external.frontmost.pid);
    assert.deepEqual(after.pointer, external.pointer);
    assert.deepEqual(after.displays, external.displays);
    const otherMoved = external.windows
      .filter((window) => window.pid !== fixturePid && window.layer === 0)
      .flatMap((window) => {
        const current = after.windows.find(
          (candidate) =>
            candidate.id === window.id && candidate.pid === window.pid,
        );
        return current && !near(window.bounds, current.bounds)
          ? [{ before: window, after: current }]
          : [];
      });
    assert.deepEqual(otherMoved, [], "non-target windows never moved");
    pass(
      "complete cycle preserves physical display geometry and unrelated windows",
    );
    await desk("enable", { width: 1280, height: 800 });
    await desk("move", { target });
    await lab.stopHost(true);
    await lab.startHost();
    const recovered = await eventually(
      () => desk("status"),
      (status) => status.lastRecovery?.completed === true,
      "SIGKILL recovery completes from durable journal",
    );
    assert.equal(recovered.enabled, false);
    await eventually(
      lab.readState,
      (state) =>
        Boolean(
          state.windows[0] && near(state.windows[0].frame, original.frame),
        ),
      "crash recovery restores exact original window",
    );
    evidence.crash = recovered;
    pass("SIGKILL recovery restores journaled windows with process identity");
    await desk("enable", { width: 1280, height: 800 });
    await desk("move", { target });
    await lab.operatorCommand({
      action: "stop_target",
      key: lab.bundleId,
      name: "Rust Desktop Fixture",
    });
    await eventually(
      () => desk("status"),
      (status) =>
        status.enabled &&
        status.targets.every((target) => target.pid !== fixturePid),
      "per-app Stop restores target windows and retains enabled display",
    );
    await eventually(
      lab.readState,
      (state) =>
        Boolean(
          state.windows[0] && near(state.windows[0].frame, original.frame),
        ),
      "per-app Stop restores original frame",
    );
    pass("per-app Stop restores only its owned windows");
    await desk("enable", {}, "desktop-c");
    await desk("move", { target }, "desktop-c");
    await lab.operatorCommand({ action: "pause" });
    await eventually(
      () => desk("status"),
      (status) => !status.enabled,
      "Pause restores windows and destroys desk",
    );
    await lab.operatorCommand({ action: "resume" });
    evidence.final = await desk("status");
    pass("operator Pause restores and destroys Agent Desk");
  }
} catch (error) {
  failure = error;
}
try {
  await lab.close();
} catch (error) {
  failure = failure
    ? new AggregateError([failure, error], "desktop suite and cleanup failed")
    : error;
}
await writeFile(
  resolve(lab.artifact, "summary.json"),
  JSON.stringify(
    {
      suite: deferredDesk ? "rust-desktop-agent-desk" : "rust-desktop-surfaces",
      ok: failure === undefined,
      passed,
      error: failure === undefined ? null : String(failure),
      hardwareAcceptance: {
        multiplePhysicalDisplays: "not exercised in VM",
        trueHardwareRotation: "not exercised in VM",
        vmPortraitIsHardwareRotationEvidence: false,
      },
      evidence,
    },
    null,
    2,
  ),
);
assert((await readFile(resolve(lab.artifact, "summary.json"))).byteLength > 0);
if (failure) throw failure;
console.log(`Artifacts: ${lab.artifact}`);
