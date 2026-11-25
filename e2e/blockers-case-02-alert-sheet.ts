import type { Blocker } from "./blockers.js";
export async function scenario2(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  state: typeof import("./blockers.js").state;
  clickElement: typeof import("./blockers.js").clickElement;
  until: typeof import("./blockers.js").until;
}) {
  const { present, check, state, clickElement, until } = suiteContext;

  const { blocker } = await present("alertsheet", "app_sheet");
  check(
    "alert sheet: not a file panel",
    (blocker as { filePanel?: boolean }).filePanel === undefined,
    blocker,
  );
  const current = await state();
  check(
    "alert sheet: classified",
    blocker.scope === "window" &&
      blocker.style === "alert" &&
      blocker.blocksTarget &&
      blocker.agentMayDismiss,
    blocker,
  );
  check(
    "alert sheet: title, message, buttons",
    blocker.title === "Fixture Sheet Alert" &&
      blocker.message.includes("Fixture sheet alert body") &&
      ["Sheet OK", "Sheet Cancel"].every((item) =>
        blocker.buttons.includes(item),
      ),
    blocker,
  );
  check(
    "alert sheet: parent window is the main window",
    blocker.parentWindowId === current.mainWindowNumber,
    { parent: blocker.parentWindowId, main: current.mainWindowNumber },
  );
  const blocked = await clickElement("Main Action", "blocked_by_modal");
  const refusal = (blocked.result.error?.details?.blockers as Blocker[])?.[0];
  check(
    "alert sheet: click in the sheet's parent window refused",
    blocked.ok &&
      refusal?.kind === "app_sheet" &&
      refusal.title === blocker.title,
    blocked.result.error,
  );
  const other = await clickElement("Second Action");
  check(
    "alert sheet: another window of the app still works",
    other.ok,
    other.result.error,
  );
  await until(
    state,
    (value) => value.secondClicks === current.secondClicks + 1,
    "second window click",
  );
  const unchanged = await state();
  check(
    "alert sheet: blocked main window received nothing",
    unchanged.mainClicks === current.mainClicks,
    unchanged.mainClicks,
  );
  const ok = await clickElement("Sheet OK");
  check(
    "alert sheet: clicking the sheet's own button works",
    ok.ok,
    ok.result.error,
  );
  await until(
    state,
    (value) => value.responses.includes("alertsheet:Sheet OK"),
    "sheet answered",
  );
}
