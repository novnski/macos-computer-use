import assert from "node:assert/strict";
import { data, type setup } from "./rust-system-lifecycle-helpers.js";

type NativeWindow = {
  id: string;
  windowId: number;
  title: string;
  subrole: string | null;
  actionable: boolean;
  protected: boolean;
  movable: boolean;
  closable: boolean;
  bounds: { X: number; Y: number; Width: number; Height: number };
};
type Snapshot = { observationId: string; windows: NativeWindow[] };

export async function verifyNativeWindowPanels(
  lab: Awaited<ReturnType<typeof setup>>,
  pid: number,
  pass: (name: string, result?: unknown) => void,
) {
  const ordinary = async () =>
    data<{
      observationId: string;
      elements: { id: string; identifier?: string }[];
    }>(
      await lab.call({
        method: "observe",
        target: { kind: "pid", pid },
        limit: 2000,
        maxDepth: 32,
        includeBlockers: false,
        requestWebAccessibility: false,
      }),
    );
  const initial = data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "app",
      target: { kind: "pid", pid },
    }),
  );
  const main = initial.windows.find((window) =>
    window.title.startsWith("lifecycle-private-title"),
  );
  assert(main?.actionable);
  const retained = await ordinary();
  const button = retained.elements.find(
    (row) => row.identifier === "compat.increment",
  );
  assert(button);
  const noop = data<{ dispatched: boolean; unchanged: boolean }>(
    await lab.call({
      method: "system_action",
      observationId: initial.observationId,
      action: "set_frame",
      windowId: main.id,
      x: main.bounds.X,
      y: main.bounds.Y,
      width: main.bounds.Width,
      height: main.bounds.Height,
    }),
  );
  assert(!noop.dispatched && noop.unchanged);
  const beforeNoopPress = (await lab.readFixture()) as unknown as {
    compatibilityClicks: number;
  };
  data(
    await lab.call({
      method: "press",
      observationId: retained.observationId,
      elementId: button.id,
    }),
  );
  assert.equal(
    ((await lab.readFixture()) as unknown as { compatibilityClicks: number })
      .compatibilityClicks,
    beforeNoopPress.compatibilityClicks + 1,
  );
  pass(
    "genuine window noop preserves ordinary AX authority while consuming system authority",
    noop,
  );
  await lab.command("compat-panels");
  const read = async () =>
    data<Snapshot>(
      await lab.call({
        method: "system_read",
        kind: "app",
        target: { kind: "pid", pid },
      }),
    );
  let snapshot = await read();
  const panel = snapshot.windows.find(
    (row) => row.title === "Compatibility App Panel",
  );
  const unsupported = snapshot.windows.find(
    (row) => row.title === "Compatibility Unsupported Dialog",
  );
  const protectedDialog = snapshot.windows.find(
    (row) => row.title === "Compatibility Protected Dialog",
  );
  assert(panel?.actionable && panel.movable && panel.closable);
  assert.notEqual(
    panel.subrole,
    "AXStandardWindow",
    "real NSPanel exercises the retained nonstandard-window path",
  );
  assert(unsupported?.actionable && !unsupported.closable);
  assert(
    protectedDialog?.protected &&
      !protectedDialog.actionable &&
      protectedDialog.closable,
  );
  const before = await lab.readFixture();
  const denied = await lab.call({
    method: "system_action",
    observationId: snapshot.observationId,
    action: "close",
    windowId: protectedDialog.id,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, "security_dialog_protected");
  const notSupported = await lab.call({
    method: "system_action",
    observationId: snapshot.observationId,
    action: "close",
    windowId: unsupported.id,
  });
  assert.equal(notSupported.ok, false);
  assert.deepEqual(
    (await lab.readFixture()).windows,
    before.windows,
    "refused dialog actions make no native changes",
  );
  const oldAX = await ordinary();
  const oldButton = oldAX.elements.find(
    (row) => row.identifier === "compat.increment",
  );
  assert(oldButton);
  const moved = data<{
    matched: boolean;
    settled: boolean;
    before: NativeWindow;
    after: NativeWindow;
    dispatched: boolean;
  }>(
    await lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "move",
      windowId: panel.id,
      x: panel.bounds.X + 20,
      y: panel.bounds.Y + 20,
    }),
  );
  assert(moved.dispatched && moved.matched && moved.settled);
  assert.equal(moved.before.windowId, panel.windowId);
  assert.equal(moved.after.windowId, panel.windowId);
  assert(
    Math.abs(moved.after.bounds.X - panel.bounds.X - 20) < 1 &&
      Math.abs(moved.after.bounds.Y - panel.bounds.Y - 20) < 1,
  );
  const fenced = await lab.call({
    method: "press",
    observationId: oldAX.observationId,
    elementId: oldButton.id,
  });
  assert.equal(fenced.ok, false);
  assert.equal(fenced.error?.code, "stale_observation");
  pass(
    "exact owned app panel moves while unsupported and protected dialog closes refuse",
    { moved, denied, notSupported },
  );
  snapshot = await read();
  const closed = data<{
    closed: boolean;
    dispatched: boolean;
    after: NativeWindow | null;
  }>(
    await lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "close",
      windowId: panel.id,
    }),
  );
  assert(closed.closed && closed.dispatched && closed.after === null);
  const after = await read();
  assert(!after.windows.some((row) => row.id === panel.id));
  assert(
    after.windows.some((row) => row.id === unsupported.id) &&
      after.windows.some((row) => row.id === protectedDialog.id),
  );
  pass(
    "native panel close is verified without dismissing other dialogs",
    closed,
  );
}
