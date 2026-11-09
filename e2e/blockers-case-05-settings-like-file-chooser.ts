import type { Blocker, Observation } from "./blockers.js";
import { assertPrivateForegroundPolicy } from "./foreground-policy-file.js";
export async function scenario5(suiteContext: {
  command: typeof import("./blockers.js").command;
  until: typeof import("./blockers.js").until;
  state: typeof import("./blockers.js").state;
  own: typeof import("./blockers.js").own;
  blockers: typeof import("./blockers.js").blockers;
  fixtureId: typeof import("./blockers.js").fixtureId;
  settingsLike: typeof import("./blockers.js").settingsLike;
  check: typeof import("./blockers.js").check;
  call: typeof import("./blockers.js").call;
  button: typeof import("./blockers.js").button;
  clickElement: typeof import("./blockers.js").clickElement;
}) {
  const {
    command,
    until,
    state,
    own,
    blockers,
    fixtureId,
    settingsLike,
    check,
    call,
    button,
    clickElement,
  } = suiteContext;

  await command("opensheet");
  await until(
    state,
    (value) => value.presenting?.includes("opensheet"),
    "open sheet",
  );
  const sheets = (value: { blockers: Blocker[] }) =>
    own(value.blockers).filter((item) => item.reason === "sheet_on_window");
  const listed = await until(
    () => blockers(fixtureId, settingsLike),
    (value) => sheets(value).some((item) => item.windowId !== null),
    "open sheet listed",
  );
  check(
    "Settings-like chooser: the open sheet is a file chooser, not a permission decision",
    sheets(listed).length === 1 &&
      sheets(listed)[0].filePanel === true &&
      sheets(listed)[0].protected === false,
    sheets(listed),
  );
  // A permission-worded sheet drawn inside the chooser's frame (on the second window, moved
  // over the main one) is never part of the chooser (review of d59fbd7).
  await command("permsheet");
  await until(
    state,
    (value) => value.presenting?.includes("permsheet"),
    "permission sheet",
  );
  const withPermission = await until(
    () => blockers(fixtureId, settingsLike),
    (value) => sheets(value).length >= 2,
    "permission sheet listed",
  );
  const permission = sheets(withPermission).find((item) =>
    item.message.includes("would like to access"),
  );
  check(
    "Settings-like chooser: a permission sheet inside the chooser stays protected",
    permission?.protected === true && permission.filePanel !== true,
    sheets(withPermission),
  );
  const secondWindow = (
    (await state()) as unknown as { secondWindowNumber?: number }
  ).secondWindowNumber;
  const permissionView = (
    await call(
      "macos_observe",
      { app: fixtureId, windowId: secondWindow, limit: 200 },
      settingsLike,
    )
  ).data as unknown as Observation;
  const allow = permissionView.elements.find(
    (item) => item.role === "AXButton" && item.title === "Allow",
  );
  const refusedAllow = await call(
    "macos_click",
    {
      observationId: permissionView.observationId,
      elementId: allow?.elementId,
    },
    settingsLike,
  );
  check(
    "Settings-like chooser: its Allow button is refused as security_dialog_protected",
    refusedAllow.error?.code === "security_dialog_protected",
    refusedAllow.error ?? allow,
  );
  await command("closepermsheet");
  await until(
    state,
    (value) => value.responses.includes("permsheet:closed"),
    "permission sheet closed",
  );
  // Without permission words, and no Go to Folder sheet either: a restart notice (Later / Quit &
  // Reopen), a secure code entry, and a plain code entry with OK and Cancel as its default and
  // cancel buttons (an old Go to Folder sheet's shape, drawn by the app itself) inside the
  // chooser stay protected (allow-list, reviews of 1eea602 and fc721cf).
  for (const [name, text, button, label] of [
    ["quitsheet", "needs to restart", "Quit & Reopen", "restart notice"],
    ["securesheet", "Enter the code", "OK", "secure code sheet"],
    [
      "codesheet",
      "one-time code",
      "OK",
      "plain code sheet with default and cancel buttons",
    ],
  ] as const) {
    await command(name);
    await until(state, (value) => value.presenting?.includes(name), name);
    const withSheet = await until(
      () => blockers(fixtureId, settingsLike),
      (value) => sheets(value).some((item) => item.message.includes(text)),
      `${name} listed`,
    );
    const detour = sheets(withSheet).find((item) =>
      item.message.includes(text),
    );
    check(
      `Settings-like chooser: a ${label} inside the chooser stays protected`,
      detour?.protected === true &&
        detour.filePanel !== true &&
        (name !== "codesheet" ||
          (detour.defaultButton === "OK" && detour.cancelButton === "Cancel")),
      sheets(withSheet),
    );
    const view = (
      await call(
        "macos_observe",
        { app: fixtureId, windowId: secondWindow, limit: 200 },
        settingsLike,
      )
    ).data as unknown as Observation;
    const target = view.elements.find(
      (item) => item.role === "AXButton" && item.title === button,
    );
    const refusedButton = await call(
      "macos_click",
      { observationId: view.observationId, elementId: target?.elementId },
      settingsLike,
    );
    check(
      `Settings-like chooser: the ${label}'s ${button} button is refused as security_dialog_protected`,
      refusedButton.error?.code === "security_dialog_protected",
      refusedButton.error ?? target,
    );
    await command("closepermsheet");
    await until(
      state,
      (value) => value.responses.includes(`${name}:closed`),
      `${name} closed`,
    );
  }
  // Attached to the open panel itself, as its Go to Folder sheet is: a native field above a
  // scroll area that holds a secure field and Allow / Deny stays protected; the content views
  // are scanned for those signals (review of e0e7257).
  await command("contentsheet");
  await until(
    state,
    (value) => value.presenting?.includes("contentsheet"),
    "content sheet",
  );
  const openSheetId = sheets(listed)[0].windowId;
  const withContent = await until(
    () => blockers(fixtureId, settingsLike),
    (value) =>
      sheets(value).some((item) => item.message !== "Fixture open sheet"),
    "content sheet listed",
  );
  const trap = sheets(withContent).find(
    (item) => item.message !== "Fixture open sheet",
  );
  check(
    "Settings-like chooser: a field above a list with a secure field and Allow / Deny, attached to the chooser, stays protected",
    trap?.protected === true &&
      trap.filePanel !== true &&
      trap.parentWindowId === openSheetId,
    { trap, openSheetId },
  );
  await command("closecontentsheet");
  await until(
    state,
    (value) => value.responses.includes("contentsheet:closed"),
    "content sheet closed",
  );
  assertPrivateForegroundPolicy(
    (await call("macos_permissions", {}, settingsLike)).data ?? {},
  );
  const activated = await call(
    "macos_activate_app",
    { app: fixtureId },
    settingsLike,
  );
  check(
    "Settings-like chooser: the fixture is activated",
    activated.ok,
    activated.error,
  );
  const observe = async () =>
    (await call("macos_observe", { app: fixtureId, limit: 2000 }, settingsLike))
      .data as unknown as Observation;
  // No menu command matches ⌘⇧G, so it goes to the chooser with the fixture in front.
  const goTo = await call(
    "macos_press_key",
    {
      observationId: (await observe()).observationId,
      key: "cmd+shift+g",
      delivery: "foreground",
    },
    settingsLike,
  );
  check("Settings-like chooser: ⌘⇧G is sent", goTo.ok, goTo.error);
  const nested = await until(
    () => blockers(fixtureId, settingsLike),
    (value) => sheets(value).length >= 2,
    "Go to Folder sheet listed",
    5000,
  );
  // The sheet's shape, which the allow-list matches (native/Blockers.swift, blockerGoToFolder):
  // the AX sheet with the Go to Folder blocker's frame, its rows to depth 4.
  const observed = await observe();
  const tree = observed.elements;
  const goToBlocker = sheets(nested).find(
    (item) => item.message === "Go to Folder",
  );
  const goToSheet = tree.find(
    (item) =>
      item.role === "AXSheet" &&
      item.bounds !== undefined &&
      goToBlocker?.bounds !== undefined &&
      Math.abs(item.bounds.width - goToBlocker.bounds.width) < 2 &&
      Math.abs(item.bounds.height - goToBlocker.bounds.height) < 2,
  );
  const depthIn = (row: (typeof tree)[number]) => {
    let depth = 0;
    for (
      let parent = row.parent;
      parent;
      parent = tree.find((item) => item.elementId === parent)?.parent
    ) {
      depth++;
      if (parent === goToSheet?.elementId) return depth;
    }
    return 0;
  };
  const shapeRows = tree.filter((row) => {
    const depth = depthIn(row);
    return depth > 0 && depth <= 4;
  });
  check(
    "Settings-like chooser: its Go to Folder sheet is part of the chooser",
    sheets(nested).every(
      (item) => item.filePanel === true && item.protected === false,
    ),
    {
      sheets: sheets(nested),
      observed: {
        rows: tree.length,
        truncated: (observed as { truncated?: boolean }).truncated,
        sheets: tree
          .filter((item) => item.role === "AXSheet")
          .map((item) => ({
            id: item.elementId,
            title: item.title,
            bounds: item.bounds,
          })),
      },
      shape: shapeRows
        .map(
          (row) =>
            `${"  ".repeat(depthIn(row) - 1)}${row.role}${row.title ? ` "${row.title}"` : ""}${row.description ? ` (${row.description})` : ""}`,
        )
        .slice(0, 60),
    },
  );
  type FocusedTextRow = (typeof tree)[number] & {
    focused?: boolean;
    value?: string;
    remoteOwner?: { pid: number; bundleId?: string };
  };
  const typingObservation = await observe();
  const focusedBefore = (typingObservation.elements as FocusedTextRow[]).filter(
    (row) =>
      row.focused === true &&
      ["AXTextField", "AXTextArea", "AXComboBox"].includes(row.role),
  );
  const typed = await call(
    "macos_type_text",
    { observationId: typingObservation.observationId, text: "/tmp" },
    settingsLike,
  );
  check(
    "Settings-like chooser: typing into the Go to Folder sheet is not refused",
    typed.ok,
    { error: typed.error, focusedBefore, goToBlocker },
  );
  // Read after this one attempt even on outcome unknown. Never replay text into
  // a chooser whose prior attempt may already have modified the destination.
  const afterTyping = await observe();
  const focusedAfter = (afterTyping.elements as FocusedTextRow[]).filter(
    (row) => row.focused === true,
  );
  check(
    "Settings-like chooser: the same focused Go to Folder editor contains the exact path",
    focusedBefore.some((before) =>
      focusedAfter.some(
        (after) =>
          after.elementId === before.elementId && after.value === "/tmp",
      ),
    ),
    { focusedBefore, focusedAfter, typing: typed.data },
  );
  for (let i = 0; i < 2; i++)
    await call(
      "macos_press_key",
      {
        observationId: (await observe()).observationId,
        key: "escape",
        delivery: "foreground",
      },
      settingsLike,
    );
  await until(
    state,
    (value) => value.responses.includes("opensheet:cancel"),
    "open sheet cancelled",
    5000,
  );
  // Any other sheet of a Settings app stays a permission decision.
  await command("sheet");
  await until(state, (value) => value.presenting?.includes("sheet"), "sheet");
  await until(
    () => blockers(fixtureId, settingsLike),
    (value) => sheets(value).length === 1,
    "document sheet listed",
  );
  const sheetObservation = await observe();
  const refused = await call(
    "macos_click",
    {
      observationId: sheetObservation.observationId,
      elementId: button(sheetObservation, "Close Sheet").elementId,
    },
    settingsLike,
  );
  check(
    "Settings-like chooser: an ordinary Settings sheet is still protected",
    refused.error?.code === "security_dialog_protected",
    refused.error,
  );
  const closed = await clickElement("Close Sheet");
  check(
    "Settings-like chooser: the ordinary sheet closes for a plain client",
    closed.ok,
    closed.result.error,
  );
}
