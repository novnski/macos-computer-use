export async function scenario2(suiteContext: {
  press: typeof import("./interface.js").press;
  check: typeof import("./interface.js").check;
  fixtureState: typeof import("./interface.js").fixtureState;
  until: typeof import("./interface.js").until;
  agentCursor: typeof import("./interface.js").agentCursor;
  records: typeof import("./interface.js").records;
  near: typeof import("./interface.js").near;
  feedback: typeof import("./interface.js").feedback;
  roles: typeof import("./interface.js").roles;
}) {
  const {
    press,
    check,
    fixtureState,
    until,
    agentCursor,
    records,
    near,
    feedback,
    roles,
  } = suiteContext;

  const clicked = await press("target");
  check("click on the fixture", clicked.ok, clicked.error);
  const target = await fixtureState("target");
  const { value: cursor, ok } = await until(
    agentCursor,
    (value) => value?.shadow?.visible === true,
  );
  records.cursor = cursor;
  check(
    "cursor labelled with the client at scale 1",
    cursor?.label === "Interface Agent" && cursor?.scale === 1,
    cursor,
  );
  check(
    "shadow shown for the target window",
    ok && cursor?.shadow.targetWindowId === target.windowNumber,
    cursor?.shadow,
  );
  check(
    "shadow sits directly below the target window",
    cursor?.shadow.directlyBelowTarget === true,
    cursor?.shadow,
  );
  check(
    "shadow matches the window frame",
    near(cursor?.shadow.targetBounds, target.frame),
    { shadow: cursor?.shadow, frame: target.frame },
  );
  const menu = (await feedback()).menu;
  records.menu = menu;
  const titles = menu.map((row) => row.title);
  // Accessibility, VoiceOver and the keyboard press a view-based item without running its action,
  // so the 6C header only shows the state and every command is a standard item.
  check(
    "header row shows the state; Pause is a standard item below it",
    menu[0]?.title === "Computer Use" &&
      menu[0]?.customView === true &&
      menu[1]?.title === "Pause computer use" &&
      menu[1]?.subtitle === undefined &&
      menu[1]?.customView === undefined,
    menu.slice(0, 2),
  );
  check(
    "Agents section with the client's row",
    titles.includes("Agents") && titles.includes("Interface Agent"),
    titles,
  );
  check(
    "app row with Stop using in its submenu",
    menu.some(
      (row) =>
        row.title === roles.target.name &&
        row.submenu?.some(
          (item) => item.title === `Stop using ${roles.target.name}`,
        ),
    ),
    titles,
  );
  check(
    "Stop all enabled",
    menu.some(
      (row) => row.title.startsWith("Stop all computer use") && row.enabled,
    ),
  );
  for (const title of [
    "Activity Timeline…",
    "Settings…",
    "Capture Privacy…",
    "Permissions and setup…",
  ])
    check(
      `menu has ${title} as a standard item`,
      menu.some((row) => row.title === title && row.customView === undefined),
      titles,
    );
}
