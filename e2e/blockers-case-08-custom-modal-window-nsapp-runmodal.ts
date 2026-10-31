export async function scenario8(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  clickElement: typeof import("./blockers.js").clickElement;
  until: typeof import("./blockers.js").until;
  state: typeof import("./blockers.js").state;
}) {
  const { present, check, clickElement, until, state } = suiteContext;

  const { blocker } = await present("modalwindow", "app_modal_window");
  check(
    "modal window: title, message and button",
    blocker.title === "Fixture Modal Window" &&
      blocker.message.includes("Fixture custom modal window") &&
      blocker.buttons.includes("Modal Done") &&
      blocker.scope === "app",
    blocker,
  );
  const blocked = await clickElement("Second Action", "blocked_by_modal");
  check(
    "modal window: other windows refused",
    blocked.ok,
    blocked.result.error,
  );
  const done = await clickElement("Modal Done");
  check("modal window: its own button works", done.ok, done.result.error);
  await until(
    state,
    (value) => value.responses.includes("modalwindow:done"),
    "modal window done",
  );
}
