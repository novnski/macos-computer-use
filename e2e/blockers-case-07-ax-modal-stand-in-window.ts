import type { Blocker } from "./blockers.js";
export async function scenario7(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  observe: typeof import("./blockers.js").observe;
  own: typeof import("./blockers.js").own;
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
    state,
    clickElement,
    clickPoint,
    sleep,
    until,
  } = suiteContext;

  // Background-safe: a window ordered front without activation whose AX shape is modal.
  const { blocker } = await present("modalflag", "app_modal_window");
  check(
    "AX-modal window: classified app-scope with title, message and button",
    blocker.scope === "app" &&
      blocker.blocksTarget &&
      blocker.agentMayDismiss &&
      blocker.title === "Fixture Flagged Modal" &&
      blocker.message.includes("Fixture flagged modal text") &&
      blocker.buttons.includes("Flagged Done"),
    blocker,
  );
  const observed = await observe(true);
  const listed = own(observed.blockers ?? []).find(
    (item) => item.kind === "app_modal_window",
  );
  check(
    "AX-modal window: observe includeBlockers maps button element IDs",
    (listed?.buttonElementIds ?? []).length >= 1,
    listed,
  );
  check(
    "AX-modal window: its close button is reported with an element ID",
    blocker.closeButton === true &&
      typeof listed?.closeButtonElementId === "string",
    listed,
  );
  const clicks = await state();
  const blocked = await clickElement("Second Action", "blocked_by_modal");
  check(
    "AX-modal window: element click on another window refused with blocked_by_modal",
    blocked.ok &&
      (blocked.result.error?.details?.blockers as Blocker[])?.[0]?.kind ===
        "app_modal_window" &&
      (blocked.result.error?.message ?? "").includes("Fixture Flagged Modal"),
    blocked.result.error,
  );
  check(
    "AX-modal window: no button cancels it, so the refusal names Escape and the close button",
    (blocked.result.error?.message ?? "").includes(
      'macos_press_key "escape"',
    ) && (blocked.result.error?.message ?? "").includes("closeButtonElementId"),
    blocked.result.error?.message,
  );
  const main = observed.windows.find(
    (item) => item.windowId === clicks.mainWindowNumber,
  );
  const b = blocker.bounds;
  const point =
    main && b
      ? [
          [main.bounds.X + 30, main.bounds.Y + main.bounds.Height - 30],
          [
            main.bounds.X + main.bounds.Width - 30,
            main.bounds.Y + main.bounds.Height - 30,
          ],
          [main.bounds.X + 30, main.bounds.Y + 60],
        ].find(
          ([x, y]) =>
            !(
              (x as number) >= b.x &&
              (x as number) <= b.x + b.width &&
              (y as number) >= b.y &&
              (y as number) <= b.y + b.height
            ),
        )
      : undefined;
  if (point) {
    const refused = await clickPoint(point[0] as number, point[1] as number);
    check(
      "AX-modal window: coordinate click on the blocked main window refused",
      refused.error?.code === "blocked_by_modal",
      refused.error,
    );
  } else
    check(
      "AX-modal window: coordinate click on the blocked main window refused",
      false,
      "no uncovered point",
    );
  await sleep(400);
  const unchanged = await state();
  check(
    "AX-modal window: blocked windows received nothing",
    unchanged.mainClicks === clicks.mainClicks &&
      unchanged.secondClicks === clicks.secondClicks,
    unchanged,
  );
  const done = await clickElement("Flagged Done");
  check("AX-modal window: its own button works", done.ok, done.result.error);
  await until(
    state,
    (value) => value.responses.includes("modalflag:done"),
    "flagged modal done",
  );
}
