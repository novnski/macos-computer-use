import assert from "node:assert/strict";
import { data, type setup } from "./rust-system-lifecycle-helpers.js";

type NativeWindow = {
  id: string;
  windowId: number;
  title: string;
  match: string;
  subrole: string | null;
  actionable: boolean;
  protected: boolean;
  movable: boolean;
  closable: boolean;
  bounds: { X: number; Y: number; Width: number; Height: number };
  quartzBounds: { Width: number; Height: number } | null;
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
  // On macOS 27 a window just ordered in can lack its CoreGraphics row or have it up to 2 pt off
  // for a moment, and the engine then correctly reports it unmatched. Reading again is passive.
  // The assertions below stay strict after 3 s, and the unsettled reads stay in the evidence.
  const panelTitles = [
    "Compatibility App Panel",
    "Compatibility Unsupported Dialog",
    "Compatibility Protected Dialog",
  ];
  const panelsSettled = (windows: NativeWindow[]) =>
    panelTitles.every((title) =>
      windows.some(
        (row) =>
          row.title === title &&
          row.match === "window_id" &&
          row.quartzBounds &&
          Math.abs(row.quartzBounds.Width - row.bounds.Width) < 1 &&
          Math.abs(row.quartzBounds.Height - row.bounds.Height) < 1,
      ),
    );
  let snapshot = await read();
  const unsettledPanelReads: unknown[] = [];
  const panelDeadline = Date.now() + 3_000;
  while (!panelsSettled(snapshot.windows) && Date.now() < panelDeadline) {
    unsettledPanelReads.push(
      snapshot.windows.map(({ windowId, match, bounds, quartzBounds }) => ({
        windowId,
        match,
        bounds,
        quartzBounds,
      })),
    );
    await Bun.sleep(100);
    snapshot = await read();
  }
  const panel = snapshot.windows.find(
    (row) => row.title === "Compatibility App Panel",
  );
  const unsupported = snapshot.windows.find(
    (row) => row.title === "Compatibility Unsupported Dialog",
  );
  const protectedDialog = snapshot.windows.find(
    (row) => row.title === "Compatibility Protected Dialog",
  );
  // The fixture's own NSWindow facts, independent of the engine's AX and Quartz reads.
  const ownWindows = (
    (await lab.readFixture()) as unknown as {
      windows: { title: string; windowId: number; visible: boolean }[];
    }
  ).windows;
  const ownPanels = panelTitles.map((title) =>
    ownWindows.find((row) => row.title === title),
  );
  // Numbers, codes and geometry only: the main window's title is deliberately private.
  const facts = JSON.stringify({
    fixture: ownPanels.map((row) => [row?.windowId, row?.visible]),
    rows: snapshot.windows.map((row) => ({
      windowId: row.windowId,
      match: row.match,
      subrole: row.subrole,
      actionable: row.actionable,
      protected: row.protected,
      movable: row.movable,
      closable: row.closable,
    })),
    unsettledReads: unsettledPanelReads.length,
    firstUnsettled: unsettledPanelReads[0] ?? null,
  });
  assert(
    ownPanels.every((row) => row?.visible),
    `fixture panels are on screen: ${facts}`,
  );
  assert(panel, `engine lists the app panel: ${facts}`);
  assert(unsupported, `engine lists the unsupported panel: ${facts}`);
  assert(protectedDialog, `engine lists the protected panel: ${facts}`);
  assert.deepEqual(
    [panel.windowId, unsupported.windowId, protectedDialog.windowId],
    ownPanels.map((row) => row?.windowId),
    "each engine row is the fixture's exact NSWindow",
  );
  assert(
    panel.actionable && panel.movable && panel.closable,
    `app panel capabilities: ${facts}`,
  );
  assert.notEqual(
    panel.subrole,
    "AXStandardWindow",
    "real NSPanel exercises the retained nonstandard-window path",
  );
  assert(
    unsupported.actionable && !unsupported.closable,
    `unsupported panel capabilities: ${facts}`,
  );
  assert(
    protectedDialog.protected &&
      !protectedDialog.actionable &&
      protectedDialog.closable,
    `protected panel capabilities: ${facts}`,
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
  assert.equal(denied.error?.outcome, "refused");
  const notSupported = await lab.call({
    method: "system_action",
    observationId: snapshot.observationId,
    action: "close",
    windowId: unsupported.id,
  });
  assert.equal(notSupported.ok, false);
  assert.equal(notSupported.error?.code, "unsupported_action");
  assert.equal(notSupported.error?.outcome, "refused");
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
    { moved, denied, notSupported, unsettledPanelReads },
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
