// Intentionally changes a VM Space; caller must have the foreground E2E gate.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { desktopLab, FixtureState } from "./rust-desktop-lab.js";
import { data, eventually } from "./rust-system-lifecycle-helpers.js";

type DesktopLab = Awaited<ReturnType<typeof desktopLab>>;
type SpaceTrigger = "press" | "command";

export async function verifyDesktopSpaceGuard(
  lab: DesktopLab,
  companion: FixtureState,
  trigger: SpaceTrigger = "command",
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND, "1");
  if (trigger === "command")
    return exerciseDesktopSpaceGuard(lab, companion, trigger, "desktop-a");

  const session = "desktop-space-guard";
  data(await lab.call({ method: "session_connected" }, session));
  const scenario = await exerciseDesktopSpaceGuard(
    lab,
    companion,
    trigger,
    session,
  ).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  try {
    data(await lab.call({ method: "session_disconnected" }, session));
  } catch (error) {
    if (!scenario.ok) {
      throw new AggregateError(
        [scenario.error, error],
        "Physical Space guard and session cleanup failed",
      );
    }
    throw error;
  }
  if (!scenario.ok) throw scenario.error;
  return scenario.value;
}

async function exerciseDesktopSpaceGuard(
  lab: DesktopLab,
  companion: FixtureState,
  trigger: SpaceTrigger,
  session: string,
) {
  const target = { kind: "pid", pid: companion.pid };
  const window = companion.windows[0];
  assert(window);
  const readLayout = async () =>
    data<{ spaces: unknown }>(
      await lab.call({ method: "desktop_read", kind: "topology", limit: 2000 }),
    );
  const persistStage = async (stage: string) => {
    await writeFile(
      resolve(lab.artifact, `stage-${stage}.json`),
      JSON.stringify(
        {
          stage,
          observedAt: new Date().toISOString(),
          monotonicMs: performance.now(),
          probe: lab.probe(),
          layout: await readLayout(),
        },
        null,
        2,
      ),
    );
  };
  const readGuard = async () =>
    data<{
      focusGuard: {
        events: {
          kind: string;
          targetPid: number;
          previousPid?: number;
          restored?: boolean;
          method?: string;
        }[];
      };
    }>(
      await lab.call(
        { method: "operator_status", session_id: session, target_key: null },
        session,
      ),
    );
  const screenshot = async (name: string) => {
    const capture = data<{ png: number[] }>(
      await lab.call({ method: "capture", target, windowId: window.windowId }),
    );
    await writeFile(resolve(lab.artifact, name), Buffer.from(capture.png));
    return name;
  };
  const before = {
    probe: lab.probe(),
    layout: await readLayout(),
    screenshot: await screenshot("space-guard-before.png"),
  };
  assert.equal(before.probe.frontmost.pid, companion.pid);
  if (trigger === "press") {
    assert(
      before.probe.displays.every(
        (display) => !(display.vendor === 0x1d5e && display.model === 0xa6d5),
      ),
      "physical Space guard requires no Agent Desk display",
    );
  }
  const eventsBefore = (await readGuard()).focusGuard.events.length;
  const fixtureBefore = await lab.readState();
  let pressReceipt: unknown;
  if (trigger === "press") {
    const fixtureWindow = fixtureBefore.windows[0];
    assert(fixtureWindow);
    const observed = data<{
      observationId: string;
      elements: { id: string; role: string; identifier?: string }[];
    }>(
      await lab.call(
        {
          method: "observe",
          target: { kind: "pid", pid: fixtureBefore.pid },
          windowId: fixtureWindow.windowId,
          limit: 100,
          maxDepth: 12,
          includeBlockers: false,
          requestWebAccessibility: false,
        },
        session,
      ),
    );
    const buttons = observed.elements.filter(
      (row) =>
        row.role === "AXButton" &&
        row.identifier === "rust-desktop-fullscreen-escape",
    );
    assert.equal(buttons.length, 1, "one exact fixture fullscreen control");
    data(
      await lab.call(
        {
          method: "observation_published",
          observationId: observed.observationId,
        },
        session,
      ),
    );
    pressReceipt = data(
      await lab.call(
        {
          method: "press",
          observationId: observed.observationId,
          elementId: buttons[0].id,
        },
        session,
      ),
    );
  } else {
    await lab.command("fullscreen-escape");
  }
  const fullscreen = await eventually(
    lab.readState,
    (state) => state.windows.some((window) => window.fullScreen),
    "real fixture fullscreen Space exists",
  );
  const restored = await eventually(
    readGuard,
    (status) =>
      status.focusGuard.events
        .slice(eventsBefore)
        .some(
          (event) =>
            event.kind === "space_switch_reverted" &&
            event.targetPid === fixtureBefore.pid &&
            event.previousPid === companion.pid &&
            event.restored === true,
        ),
    "Space guard reports an actual read-back restoration",
  );
  await eventually(
    async () => lab.probe().frontmost.pid,
    (pid) => pid === companion.pid,
    "exact prior companion remains foreground",
  );
  const after = {
    probe: lab.probe(),
    layout: await readLayout(),
    screenshot: await screenshot("space-guard-after.png"),
  };
  // The Desk has its own Space; compare the user's physical displays only.
  const physicalSpaces = (
    layout: { spaces: unknown },
    probe: typeof before.probe,
  ) => {
    const ids = new Set(
      probe.displays
        .filter(
          (display) => !(display.vendor === 0x1d5e && display.model === 0xa6d5),
        )
        .map((display) => display.id),
    );
    return (
      layout.spaces as {
        displays: { displayIds: number[]; currentSpaceId: number }[];
      }
    ).displays
      .filter((display) => display.displayIds.some((id) => ids.has(id)))
      .map((display) => ({
        displayIds: display.displayIds,
        currentSpaceId: display.currentSpaceId,
      }));
  };
  assert.deepEqual(
    physicalSpaces(after.layout, after.probe),
    physicalSpaces(before.layout, before.probe),
  );
  assert.deepEqual(after.probe.pointer, before.probe.pointer);
  await persistStage("before-exit-fullscreen");
  await lab.command("exit-fullscreen");
  await eventually(
    lab.readState,
    (state) => state.windows.every((window) => !window.fullScreen),
    "fixture exits its own fullscreen Space for cleanup",
  );
  await persistStage("after-exit-fullscreen");
  await lab.command("close-escape");
  await eventually(
    lab.readState,
    (state) => state.windows.length === fixtureBefore.windows.length,
    "fixture closes its own escape window",
  );
  await persistStage("after-close-escape");
  return {
    before,
    fullscreen,
    after,
    focusEvents: restored.focusGuard.events.slice(eventsBefore),
    pressReceipt,
  };
}
