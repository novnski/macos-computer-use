import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { socketPath } from "./socket-dir.js";
export async function phase5(suiteContext: {
  connect: typeof import("./activity.js").connect;
  reduceMotionStore: typeof import("./activity.js").reduceMotionStore;
  clients: typeof import("./activity.js").clients;
  press: typeof import("./activity.js").press;
  feedback: typeof import("./activity.js").feedback;
  evidence: typeof import("./activity.js").evidence;
  check: typeof import("./activity.js").check;
  linkTarget: string;
  call: typeof import("./activity.js").call;
  dir: typeof import("./activity.js").dir;
  until: typeof import("./activity.js").until;
  fixtureState: typeof import("./activity.js").fixtureState;
  fixtureCommand: typeof import("./activity.js").fixtureCommand;
  windowList: typeof import("./activity.js").windowList;
  observe: typeof import("./activity.js").observe;
}) {
  const {
    connect,
    reduceMotionStore,
    clients,
    press,
    feedback,
    evidence,
    check,
    linkTarget,
    call,
    dir,
    until,
    fixtureState,
    fixtureCommand,
    windowList,
    observe,
  } = suiteContext;

  const reducedSocket = socketPath("reduced.sock");
  const reduced = await connect("Activity Agent C", {
    MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
    MACOS_COMPUTER_USE_SOCKET_PATH: reducedSocket,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: `${reducedSocket}.engine`,
    MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(dir, "store-reduced"),
    MACOS_COMPUTER_USE_E2E_REDUCE_MOTION: "1",
  });
  clients.push(reduced);
  const worker = (await call(reduced, "macos_permissions")).data ?? {};
  const before = await fixtureState();
  const observed = await observe(reduced);
  const targetPoints = ["Press A", "Press B"].map((title) => {
    const bounds = observed.elements.find(
      (element) => element.title === title,
    )?.bounds;
    return (
      bounds && {
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      }
    );
  });
  // This orders fixture windows without activating the app; independently confirm both action
  // points are uncovered before expecting visible cursor panels.
  await fixtureCommand("front");
  const uncovered = await until(
    async () => ({ rows: windowList(), fixture: await fixtureState() }),
    ({ rows, fixture }) =>
      fixture.active === false &&
      before.windows.every((windowId, index) => {
        const point = targetPoints[index];
        const order = rows.findIndex((row) => row.id === windowId);
        return (
          !!point &&
          order >= 0 &&
          !rows
            .slice(0, order)
            .some(
              (row) =>
                row.pid !== Number(worker.pid) &&
                row.layer === 0 &&
                point.x >= row.bounds.X &&
                point.y >= row.bounds.Y &&
                point.x < row.bounds.X + row.bounds.Width &&
                point.y < row.bounds.Y + row.bounds.Height,
            )
        );
      }),
  );
  check(
    "Reduce Motion fixture targets are visible without activation",
    uncovered.ok,
    {
      fixture: uncovered.value.fixture,
      points: targetPoints,
      windows: uncovered.value.rows.slice(0, 25),
    },
  );
  const reducedClick = await press(
    reduced,
    "Press B",
    "Presses B with Reduce Motion",
  );
  const initialEffect = await until(
    fixtureState,
    (value) => value.presses?.[1] === (before.presses?.[1] ?? -1000) + 1,
  );
  const initial = (
    await until(
      () => feedback(reduced),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.label === "Activity Agent C" &&
            cursor.targetWindowId === before.windows[1] &&
            cursor.visible &&
            cursor.motion === "thinking_static" &&
            cursor.lastMove === "jump",
        ),
    )
  ).value;
  const initialCursor = initial.cursors.find(
    (cursor) => cursor.label === "Activity Agent C",
  );
  const initialPanel = windowList().find(
    (row) => row.id === initialCursor?.windowId,
  );
  const movedClick = await press(
    reduced,
    "Press A",
    "Moves C's cursor under Reduce Motion",
  );
  const movedEffect = await until(
    fixtureState,
    (value) => value.presses?.[0] === (before.presses?.[0] ?? -1000) + 1,
  );
  const calm = (
    await until(
      () => feedback(reduced),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.label === "Activity Agent C" &&
            cursor.targetWindowId === before.windows[0] &&
            cursor.visible &&
            cursor.motion === "thinking_static" &&
            cursor.lastMove === "jump",
        ),
    )
  ).value;
  const calmCursor = calm.cursors.find(
    (cursor) => cursor.label === "Activity Agent C",
  );
  const afterWindows = windowList();
  const movedPanel = afterWindows.find(
    (row) => row.id === calmCursor?.windowId,
  );
  const panelIndex = afterWindows.findIndex(
    (row) => row.id === calmCursor?.windowId,
  );
  const targetIndex = afterWindows.findIndex(
    (row) => row.id === before.windows[0],
  );
  evidence.reduceMotion = {
    feedback: calm.reduceMotion,
    initialCursor,
    cursor: calmCursor,
    initialPanel,
    movedPanel,
    worker,
    uncovered: uncovered.ok,
  };
  check(
    "Reduce Motion: the cursor jumps and thinks without motion",
    uncovered.ok &&
      reducedClick.ok &&
      initialEffect.ok &&
      movedClick.ok &&
      movedEffect.ok &&
      calm.reduceMotion.enabled === true &&
      calm.reduceMotion.source === "test_override" &&
      initialCursor?.lastMove === "jump" &&
      initialCursor.motion === "thinking_static" &&
      calmCursor?.lastMove === "jump" &&
      calmCursor.motion === "thinking_static" &&
      !!initialPanel &&
      !!movedPanel &&
      movedPanel.pid === Number(worker.pid) &&
      initialPanel.bounds.X - movedPanel.bounds.X > 300 &&
      panelIndex >= 0 &&
      panelIndex < targetIndex &&
      movedEffect.value.active === false,
    {
      reduceMotion: calm.reduceMotion,
      cursors: calm.cursors,
      initialPanel,
      movedPanel,
      worker,
      panelIndex,
      targetIndex,
      fixture: movedEffect.value,
      uncovered: uncovered.ok,
    },
  );
  // This worker's store has default settings: notices are off and nothing is shown or kept.
  const presence = calm.presence as unknown as {
    enabled: boolean;
    visible: unknown[];
    recent: unknown[];
    announced: Record<string, unknown>;
  };
  check(
    "notices are off by default: no notice, no bookkeeping",
    presence.enabled === false &&
      presence.visible.length === 0 &&
      presence.recent.length === 0 &&
      Object.keys(presence.announced).length === 0,
    presence,
  );
  await call(reduced, "turn_ended", { hook_event_name: "Stop" });
  await fixtureCommand("back");

  const refusedSocket = socketPath("refused.sock");
  const refused = await connect("Activity Agent D", {
    MACOS_COMPUTER_USE_SOCKET_PATH: refusedSocket,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: `${refusedSocket}.engine`,
    MACOS_COMPUTER_USE_ACTIVITY_DIR: reduceMotionStore,
  });
  clients.push(refused);
  const refusedClick = await press(
    refused,
    "Press B",
    "Acts with a refused store",
  );
  const refusedStore = (await feedback(refused)).activity;
  check(
    "a symbolic link at the store path is refused and reported; the action still succeeds",
    refusedClick.ok &&
      /symlink/i.test(refusedStore.storageError ?? "") &&
      (await readdir(linkTarget)).length === 0,
    {
      storageError: refusedStore.storageError,
      target: await readdir(linkTarget),
    },
  );
  await call(refused, "turn_ended", { hook_event_name: "Stop" });
}
