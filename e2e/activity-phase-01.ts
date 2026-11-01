import { launchInBackground } from "./focus-guard.js";
export async function phase1(suiteContext: {
  fixture: typeof import("./activity.js").fixture;
  fixtureApp: typeof import("./activity.js").fixtureApp;
  statePath: typeof import("./activity.js").statePath;
  fixtureState: typeof import("./activity.js").fixtureState;
  until: typeof import("./activity.js").until;
  socket: typeof import("./activity.js").socket;
  store: typeof import("./activity.js").store;
  connect: typeof import("./activity.js").connect;
  clients: typeof import("./activity.js").clients;
  check: typeof import("./activity.js").check;
  call: typeof import("./activity.js").call;
  workerPid: typeof import("./activity.js").workerPid;
  evidence: typeof import("./activity.js").evidence;
  press: typeof import("./activity.js").press;
  activity: typeof import("./activity.js").activity;
  feedback: typeof import("./activity.js").feedback;
  windowList: typeof import("./activity.js").windowList;
  fixtureCommand: typeof import("./activity.js").fixtureCommand;
  sleep: typeof import("./activity.js").sleep;
}) {
  const {
    fixtureApp,
    statePath,
    fixtureState,
    until,
    socket,
    store,
    connect,
    clients,
    check,
    call,
    evidence,
    press,
    activity,
    feedback,
    windowList,
    fixtureCommand,
    sleep,
  } = suiteContext;

  suiteContext.fixture = await launchInBackground(
    fixtureApp,
    [statePath],
    async () => (await fixtureState()).pid,
  );
  const ready = await until(fixtureState, (s) => s.windows?.length === 2);
  if (!ready.ok) throw new Error("fixture windows did not open");
  const [windowA, windowB] = ready.value.windows;
  const daemonEnv = {
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_ACTIVITY_DIR: store,
    MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S: "6",
  };
  const agentA = await connect("Activity Agent A", daemonEnv);
  clients.push(agentA);
  const agentB = await connect("Activity Agent B", daemonEnv);
  clients.push(agentB);

  // ---------- schemas ----------
  const tools = (await agentA.listTools()).tools;
  const activityTool = tools.find((tool) => tool.name === "macos_activity");
  check(
    "macos_activity is listed read-only",
    activityTool?.annotations?.readOnlyHint === true,
    activityTool?.annotations,
  );
  const withSummary = tools
    .filter(
      (tool) =>
        (tool.inputSchema as { properties?: Record<string, unknown> })
          .properties?.summary !== undefined,
    )
    .map((tool) => tool.name)
    .sort();
  const mutating = tools
    .filter(
      (tool) =>
        tool.annotations?.readOnlyHint === false &&
        !["js", "js_reset", "turn_ended"].includes(tool.name),
    )
    .map((tool) => tool.name)
    .sort();
  check(
    "every mutating native tool takes summary",
    mutating.every((name) => withSummary.includes(name)),
    { mutating, withSummary },
  );

  const permissions = (await call(agentA, "macos_permissions")).data ?? {};
  suiteContext.workerPid = Number(permissions.pid);
  evidence.worker = {
    pid: suiteContext.workerPid,
    bundlePath: permissions.bundlePath,
    accessibility: permissions.accessibility,
    screenRecording: permissions.screenRecording,
  };
  if (permissions.accessibility !== true)
    throw new Error("blocked: the test worker has no Accessibility permission");

  // ---------- two sessions, two cursors ----------
  const clickA = await press(
    agentA,
    "Press A",
    "Presses A for the activity test",
  );
  const clickB = await press(
    agentB,
    "Press B",
    "Presses B for the activity test",
  );
  check("both sessions clicked", clickA.ok && clickB.ok, {
    a: clickA.error,
    b: clickB.error,
  });
  const presses = await until(
    fixtureState,
    (s) => s.presses?.[0] === 1 && s.presses?.[1] === 1,
  );
  check("fixture saw one press in each window", presses.ok, presses.value);
  const rowsA = (
    await until(
      async () => (await activity(agentA)).entries,
      (rows) =>
        rows.some(
          (entry) => entry.summary === "Presses A for the activity test",
        ),
    )
  ).value;
  const rowsB = (
    await until(
      async () => (await activity(agentB)).entries,
      (rows) =>
        rows.some(
          (entry) => entry.summary === "Presses B for the activity test",
        ),
    )
  ).value;
  const sessionA = rowsA.find(
    (entry) => entry.summary === "Presses A for the activity test",
  )?.session;
  const sessionB = rowsB.find(
    (entry) => entry.summary === "Presses B for the activity test",
  )?.session;
  check(
    "each connection has a distinct session and sees its own action",
    typeof sessionA === "string" &&
      typeof sessionB === "string" &&
      sessionA.length > 0 &&
      sessionB.length > 0 &&
      sessionA !== sessionB &&
      rowsA.every((entry) => entry.session === sessionA) &&
      rowsB.every((entry) => entry.session === sessionB),
    { sessionA, sessionB, rowsA, rowsB },
  );
  if (
    typeof sessionA !== "string" ||
    typeof sessionB !== "string" ||
    !sessionA ||
    !sessionB ||
    sessionA === sessionB
  )
    throw new Error("Cannot associate independent Activity sessions");
  const both = (
    await until(
      () => feedback(agentA),
      (value) =>
        value.cursors.filter(
          (cursor) =>
            (cursor.session === sessionA || cursor.session === sessionB) &&
            cursor.visible &&
            cursor.motion.startsWith("thinking"),
        ).length === 2,
    )
  ).value;
  const cursorA = both.cursors.find((cursor) => cursor.session === sessionA);
  const cursorB = both.cursors.find((cursor) => cursor.session === sessionB);
  evidence.cursors = both.cursors;
  check(
    "one cursor per session, both visible",
    !!cursorA?.visible && !!cursorB?.visible && both.cursors.length === 2,
    both.cursors,
  );
  check(
    "each cursor above its own target window",
    cursorA?.targetWindowId === windowA && cursorB?.targetWindowId === windowB,
    {
      windowA,
      windowB,
      a: cursorA?.targetWindowId,
      b: cursorB?.targetWindowId,
    },
  );
  check(
    "distinct colors and client labels",
    cursorA?.color !== cursorB?.color &&
      cursorA?.label === "Activity Agent A" &&
      cursorB?.label === "Activity Agent B",
    {
      a: [cursorA?.color, cursorA?.label],
      b: [cursorB?.color, cursorB?.label],
    },
  );
  check(
    "macos_feedback cursorVisible/cursorWindowId describe the caller's cursor",
    both.cursorVisible === true && both.cursorWindowId === cursorA?.windowId,
    { cursorWindowId: both.cursorWindowId, a: cursorA?.windowId },
  );
  const list = windowList();
  evidence.windowList = list;
  const index = (id?: number) => list.findIndex((row) => row.id === id);
  check(
    "window list: two worker cursor panels on screen, each in front of its target",
    [cursorA, cursorB].every(
      (cursor) =>
        index(cursor?.windowId) >= 0 &&
        list[index(cursor?.windowId)].pid === suiteContext.workerPid &&
        index(cursor?.windowId) < index(cursor?.targetWindowId),
    ),
    {
      a: [index(cursorA?.windowId), index(windowA)],
      b: [index(cursorB?.windowId), index(windowB)],
    },
  );
  const systemReduceMotion = both.reduceMotion.enabled;
  evidence.systemReduceMotion = both.reduceMotion;
  check(
    "between actions the cursor shows the thinking state",
    cursorA?.motion === (systemReduceMotion ? "thinking_static" : "thinking"),
    cursorA?.motion,
  );

  // ---------- presence ----------
  const starts = both.presence.visible.filter(
    (notice) => notice.kind === "start",
  );
  evidence.presenceStart = both.presence;
  const noticeA = starts.find((notice) => notice.session === sessionA);
  const noticeB = starts.find((notice) => notice.session === sessionB);
  check(
    "a start notice per session names client, app and how to stop",
    noticeA?.text ===
      `Activity Agent A is using Activity Fixture · ${both.presence.stopHint}` &&
      noticeB?.text ===
        `Activity Agent B is using Activity Fixture · ${both.presence.stopHint}`,
    starts.map((notice) => notice.text),
  );
  check(
    "notices are non-activating, click-through worker panels on screen",
    [noticeA, noticeB].every(
      (notice) =>
        notice?.nonActivating === true &&
        notice.ignoresMouse === true &&
        list.some(
          (row) =>
            row.id === notice.windowId && row.pid === suiteContext.workerPid,
        ),
    ),
  );
  check(
    "stop hint uses the menu wording until a global shortcut exists",
    both.presence.stopHint === "Stop all computer use in the menu bar" ||
      /to stop$/.test(both.presence.stopHint),
    both.presence.stopHint,
  );
  const initialPanel = list.find((row) => row.id === cursorA?.windowId);
  const movedAction = await press(agentA, "Press B", "Moves A's cursor to B");
  const glided = (
    await until(
      () => feedback(agentA),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.session === sessionA &&
            cursor.targetWindowId === windowB &&
            cursor.visible &&
            cursor.lastMove === (systemReduceMotion ? "jump" : "glide"),
        ),
    )
  ).value.cursors.find((cursor) => cursor.session === sessionA);
  const movedPanel = (
    await until(
      () => windowList().find((row) => row.id === glided?.windowId),
      (row) =>
        !!row && !!initialPanel && row.bounds.X - initialPanel.bounds.X > 300,
    )
  ).value;
  check(
    "a shown cursor moves to the other real window (glides unless Reduce Motion)",
    movedAction.ok &&
      glided?.targetWindowId === windowB &&
      glided.lastMove === (systemReduceMotion ? "jump" : "glide") &&
      !!initialPanel &&
      !!movedPanel &&
      movedPanel.bounds.X - initialPanel.bounds.X > 300,
    { initialPanel, movedPanel, cursor: glided },
  );
  const repeat = await feedback(agentA);
  const startsForA = [...repeat.presence.visible, ...repeat.presence.recent]
    .filter((notice) => notice.kind === "start" && notice.session === sessionA)
    .map((notice) => notice.text);
  check(
    "no second notice for the same app in the same task",
    startsForA.length === 1,
    startsForA,
  );
  const gone = await until(
    () => feedback(agentA),
    (value) =>
      value.presence.visible.every((notice) => notice.kind !== "start"),
    7000,
  );
  // The panels fade out for 0.25 s after the notice ends.
  const closed = await until(
    () => windowList(),
    (rows) =>
      [noticeA, noticeB].every(
        (notice) => !rows.some((row) => row.id === notice?.windowId),
      ),
    2000,
  );
  check(
    "start notices close on their own and leave the window list",
    gone.ok && closed.ok,
    {
      visible: gone.value.presence.visible,
      notices: [noticeA?.windowId, noticeB?.windowId],
    },
  );

  // ---------- covered target ----------
  await fixtureCommand("front");
  await sleep(300);
  await press(agentA, "Press A", "Presses A before covering");
  const beforeCover = (await feedback(agentA)).cursors.find(
    (cursor) => cursor.session === sessionA,
  );
  return { agentA, agentB, permissions, sessionA, sessionB, beforeCover };
}
