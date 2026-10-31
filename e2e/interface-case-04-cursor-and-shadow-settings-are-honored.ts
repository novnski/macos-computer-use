export async function scenario4(suiteContext: {
  writeSettings: typeof import("./interface.js").writeSettings;
  press: typeof import("./interface.js").press;
  until: typeof import("./interface.js").until;
  agentCursor: typeof import("./interface.js").agentCursor;
  records: typeof import("./interface.js").records;
  check: typeof import("./interface.js").check;
  roles: typeof import("./interface.js").roles;
}) {
  const { writeSettings, press, until, agentCursor, records, check, roles } =
    suiteContext;

  await writeSettings({
    windowShadow: false,
    cursorScale: 1.5,
    cursorLabel: "client_app",
  });
  await press("target");
  const { value: cursor } = await until(
    agentCursor,
    (value) => value?.scale === 1.5,
  );
  records.customCursor = cursor;
  check(
    "shadow off: no shadow",
    cursor?.shadow.visible === false,
    cursor?.shadow,
  );
  check("scale 1.5 applied", cursor?.scale === 1.5, cursor);
  check(
    "label shows client and app",
    cursor?.label === `Interface Agent · ${roles.target.name}`,
    cursor?.label,
  );
  await writeSettings({
    windowShadow: true,
    cursorScale: 1,
    cursorLabel: "client",
  });
}
