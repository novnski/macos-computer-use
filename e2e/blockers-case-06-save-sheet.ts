export async function scenario6(suiteContext: {
  present: typeof import("./blockers.js").present;
  call: typeof import("./blockers.js").call;
  fixtureId: typeof import("./blockers.js").fixtureId;
  check: typeof import("./blockers.js").check;
  clickElement: typeof import("./blockers.js").clickElement;
  until: typeof import("./blockers.js").until;
  state: typeof import("./blockers.js").state;
}) {
  const { present, call, fixtureId, check, clickElement, until, state } =
    suiteContext;

  const { blocker } = await present("savesheet", "app_sheet");
  // The blocker names the sheet's window; the sheet is no Accessibility window of the app, and
  // capturing it by that ID was refused as wrong_window (smoke-1 on 6f91869, Automator 258922d0).
  const sheetShot = await call("macos_screenshot", {
    app: fixtureId,
    windowId: blocker.windowId,
    image: { maxLongEdge: 400 },
  });
  check(
    "save sheet: its window is captured by the ID the blocker names",
    sheetShot.ok && sheetShot.images === 1,
    sheetShot.error,
  );
  check(
    "save sheet: panel sheet",
    blocker.style === "panel" &&
      ["Cancel", "Save"].every((item) => blocker.buttons.includes(item)),
    blocker,
  );
  // A file chooser is ordinary UI, also as a System Settings sheet (section 11ab).
  check(
    "save sheet: reported as a file panel",
    (blocker as { filePanel?: boolean }).filePanel === true,
    blocker,
  );
  check(
    "save sheet: text field values are not read",
    !JSON.stringify(blocker).includes("fixture-untitled"),
    blocker.message,
  );
  const cancel = await clickElement("Cancel");
  check("save sheet: Cancel works", cancel.ok, cancel.result.error);
  await until(
    state,
    (value) => value.responses.includes("savesheet:cancel"),
    "save sheet cancelled",
  );
}
