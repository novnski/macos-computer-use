// Intentionally changes a VM Space; caller must have the foreground E2E gate.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { desktopLab, FixtureState } from "./rust-desktop-lab.js";
import { data, eventually } from "./rust-system-lifecycle-helpers.js";

export async function verifyDesktopSpaceGuard(
  lab: Awaited<ReturnType<typeof desktopLab>>,
  companion: FixtureState,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND, "1");
  const target = { kind: "pid", pid: companion.pid };
  const window = companion.windows[0];
  assert(window);
  const readLayout = async () =>
    data<{ spaces: unknown }>(
      await lab.call({ method: "desktop_read", kind: "topology", limit: 2000 }),
    );
  const readGuard = async () =>
    data<{
      focusGuard: {
        events: {
          kind: string;
          targetPid: number;
          restored?: boolean;
          method?: string;
        }[];
      };
    }>(
      await lab.call({
        method: "operator_status",
        session_id: "desktop-a",
        target_key: null,
      }),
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
  const eventsBefore = (await readGuard()).focusGuard.events.length;
  const fixtureBefore = await lab.readState();
  await lab.command("fullscreen-escape");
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
            event.kind === "space_switch_reverted" && event.restored === true,
        ),
    "Space guard reports an actual read-back restoration",
  ).catch(async (error: unknown) => {
    // Passive evidence only: what the guard, the window server and the fixture saw.
    const evidence = {
      guard: (await readGuard()).focusGuard,
      probe: lab.probe().frontmost,
      fixture: await lab.readState(),
      companion: companion.pid,
    };
    throw new Error(`${String(error)}; ${JSON.stringify(evidence)}`);
  });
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
  await lab.command("exit-fullscreen");
  await eventually(
    lab.readState,
    (state) => state.windows.every((window) => !window.fullScreen),
    "fixture exits its own fullscreen Space for cleanup",
  );
  await lab.command("close-escape");
  await eventually(
    lab.readState,
    (state) => state.windows.length === fixtureBefore.windows.length,
    "fixture closes its own escape window",
  );
  return {
    before,
    fullscreen,
    after,
    focusEvents: restored.focusGuard.events.slice(eventsBefore),
  };
}
