import type { Blocker } from "./blockers.js";
export async function scenario2(suiteContext: {
  present: typeof import("./blockers.js").present;
  check: typeof import("./blockers.js").check;
  state: typeof import("./blockers.js").state;
  clickElement: typeof import("./blockers.js").clickElement;
  until: typeof import("./blockers.js").until;
  client: typeof import("./blockers.js").client;
  fixtureId: typeof import("./blockers.js").fixtureId;
  steps: typeof import("./blockers.js").steps;
}) {
  const {
    present,
    check,
    state,
    clickElement,
    until,
    client,
    fixtureId,
    steps,
  } = suiteContext;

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
  check(
    "alert sheet: click in the sheet's parent window refused",
    blocked.ok &&
      (blocked.result.error?.details?.blockers as Blocker[])?.[0]?.kind ===
        "app_sheet",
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
  // The JavaScript API reports the same blockers and surfaces the refusal as an error string.
  // Rust tree lines read `[N] @ref AXButton title="…"`; the legacy form was `[N] AXButton "…"`.
  const js = await client.callTool({
    name: "js",
    arguments: {
      code: `const app = await cua.getApp(${JSON.stringify(fixtureId)});
const found = await app.getBlockers({ emit: false });
const text = await app.getAXState({ emit: false, disableDiffing: true });
const id = Number(text.match(/\\[(\\d+)\\] (?:@[^ ]+ )?AXButton (?:title=)?"Main Action"/)[1]);
let error = "";
try { await app.click(id); } catch (caught) { error = String(caught); }
nodeRepl.write(JSON.stringify({ kinds: found.map((item) => item.kind), error }));`,
    },
  });
  const texts = (js.content as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "");
  const line = texts
    .flatMap((item) => item.split("\n"))
    .find((item) => item.startsWith('{"kinds"'));
  const parsed = line
    ? (JSON.parse(line) as { kinds: string[]; error: string })
    : undefined;
  steps.push({
    name: "js getBlockers",
    result: parsed ?? texts.map((item) => item.slice(0, 400)),
  });
  check(
    "js: app.getBlockers reports the sheet",
    parsed?.kinds.includes("app_sheet") === true,
    parsed,
  );
  check(
    "js: blocked click throws blocked_by_modal naming the sheet",
    (parsed?.error ?? "").includes("blocked_by_modal") &&
      (parsed?.error ?? "").includes("Fixture Sheet Alert"),
    parsed?.error,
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
