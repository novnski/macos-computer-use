export async function scenario3(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  observe: typeof import("./blockers.js").observe;
  button: typeof import("./blockers.js").button;
  call: typeof import("./blockers.js").call;
  until: typeof import("./blockers.js").until;
  state: typeof import("./blockers.js").state;
}) {
  const { present, check, observe, button, call, until, state } = suiteContext;

  const { blocker } = await present("sheet", "app_sheet");
  check(
    "document sheet: classified custom",
    blocker.style === "custom" &&
      blocker.message.includes("Fixture document sheet text") &&
      blocker.buttons.includes("Close Sheet"),
    blocker,
  );
  const observation = await observe();
  const close = button(observation, "Close Sheet");
  if (!close.bounds) throw new Error("Close Sheet has no bounds");
  const point = await call("macos_click", {
    observationId: observation.observationId,
    x: close.bounds.x + close.bounds.width / 2,
    y: close.bounds.y + close.bounds.height / 2,
  });
  check(
    "document sheet: coordinate click inside the sheet is dispatched",
    point.ok,
    point.error,
  );
  const answered = await until(
    state,
    (value) => value.responses.includes("sheet:closed"),
    "sheet closed by coordinate click",
    4000,
  ).then(
    () => true,
    () => false,
  );
  check(
    "document sheet: coordinate click reached the sheet's button",
    answered,
  );
}
