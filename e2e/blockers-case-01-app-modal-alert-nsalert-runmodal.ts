import type { Blocker } from "./blockers.js";
export async function scenario1(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  observe: typeof import("./blockers.js").observe;
  own: typeof import("./blockers.js").own;
  call: typeof import("./blockers.js").call;
  fixtureId: typeof import("./blockers.js").fixtureId;
  state: typeof import("./blockers.js").state;
  clickElement: typeof import("./blockers.js").clickElement;
  clickPoint: typeof import("./blockers.js").clickPoint;
  sleep: typeof import("./blockers.js").sleep;
  until: typeof import("./blockers.js").until;
}) {
  const {
    present,
    check,
    observe,
    own,
    call,
    fixtureId,
    state,
    clickElement,
    clickPoint,
    sleep,
    until,
  } = suiteContext;

  const { blocker } = await present("alert", "app_alert");
  check(
    "alert: classified",
    blocker.scope === "app" &&
      blocker.blocksTarget &&
      blocker.agentMayDismiss &&
      !blocker.protected &&
      blocker.style === "alert",
    blocker,
  );
  check(
    "alert: title, message and buttons",
    blocker.title === "Fixture Alert Title" &&
      blocker.message.includes("Fixture alert message body") &&
      ["Proceed", "Cancel"].every((item) => blocker.buttons.includes(item)),
    blocker,
  );
  check(
    "alert: window id",
    typeof blocker.windowId === "number" && blocker.windowId > 0,
    blocker.windowId,
  );
  const observed = await observe(true);
  // A modally run alert sits at the modal-panel window level, like Qt's dialogs (Anaconda's
  // sign-in dialog could not be captured, round 3 d2b53cf2): it is one of the app's windows now
  // (docs/features/tool-loop.md, section 12f).
  check(
    "alert: listed among the app's windows (modal-panel level)",
    observed.windows.some((item) => item.windowId === blocker.windowId),
    observed.windows.map((item) => item.windowId),
  );
  const listed = own(observed.blockers ?? []).find(
    (item) => item.kind === "app_alert",
  );
  check(
    "alert: observe includeBlockers maps button element IDs",
    (listed?.buttonElementIds ?? []).length >= 2,
    listed,
  );
  // Opt-in: ScreenCaptureKit must not run while macOS shows a capture consent prompt.
  if (
    process.env.MACOS_COMPUTER_USE_E2E_BLOCKER_SCREENSHOTS === "1" &&
    blocker.windowId
  )
    await call("macos_screenshot", {
      app: fixtureId,
      windowId: blocker.windowId,
    });
  const clicks = await state();
  const blocked = await clickElement("Second Action", "blocked_by_modal");
  const details = blocked.result.error?.details?.blockers as
    | Blocker[]
    | undefined;
  check(
    "alert: element click on another window refused with blocked_by_modal",
    blocked.ok && details?.[0]?.kind === "app_alert",
    blocked.result.error,
  );
  check(
    "alert: a dialog with Cancel gets no Escape guidance",
    !(blocked.result.error?.message ?? "").includes("Escape"),
    blocked.result.error?.message,
  );
  check(
    "alert: error message names the blocker",
    (blocked.result.error?.message ?? "").includes("Fixture Alert Title"),
    blocked.result.error?.message,
  );
  // A refusal that sent nothing leaves its observation and the look gate as they were (smoke-2,
  // a08d4ef6): the same observation is refused again for the same reason, and an
  // observation-free command is not sent to look first.
  const again = await call("macos_click", {
    observationId: blocked.observationId,
    elementId: blocked.elementId,
  });
  check(
    "alert: the refused click's observation still works",
    again.error?.code === "blocked_by_modal",
    again.error,
  );
  const free = await call("macos_menu", {
    action: "invoke",
    app: fixtureId,
    path: ["No Such Menu", "No Such Command"],
  });
  check(
    "alert: a refusal that sent nothing leaves no look gate",
    free.error !== undefined && free.error.code !== "observation_required",
    free.error,
  );
  const observation = await observe();
  const main = observation.windows.find(
    (item) => item.windowId === clicks.mainWindowNumber,
  );
  if (main && blocker.bounds) {
    const b = blocker.bounds;
    const corners = [
      [main.bounds.X + 30, main.bounds.Y + main.bounds.Height - 30],
      [
        main.bounds.X + main.bounds.Width - 30,
        main.bounds.Y + main.bounds.Height - 30,
      ],
      [main.bounds.X + 30, main.bounds.Y + 60],
    ].filter(
      ([x, y]) =>
        !(x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height),
    );
    if (corners.length) {
      const [x, y] = corners[0] as [number, number];
      const point = await clickPoint(x, y);
      check(
        "alert: coordinate click on the blocked main window refused",
        point.error?.code === "blocked_by_modal",
        point.error,
      );
    } else
      check(
        "alert: coordinate click on the blocked main window refused",
        false,
        "no uncovered point",
      );
  }
  await sleep(400);
  const unchanged = await state();
  check(
    "alert: blocked windows received nothing",
    unchanged.secondClicks === clicks.secondClicks &&
      unchanged.mainClicks === clicks.mainClicks,
    unchanged,
  );
  const proceed = await clickElement("Proceed");
  check(
    "alert: clicking the alert's own button works",
    proceed.ok,
    proceed.result.error,
  );
  await until(
    state,
    (value) => value.responses.includes("alert:Proceed"),
    "alert answered",
  );
  check("alert: fixture recorded Proceed", true);
}
