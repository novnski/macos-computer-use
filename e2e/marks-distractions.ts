import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import {
  appKitFixture,
  assertBehindUser,
  boardStatePath,
  call,
  centre,
  check,
  command,
  type Distraction,
  dir,
  inside,
  launched,
  observeMarks,
  placed,
  popupApp,
  type Quality,
  readBoard,
  readJSON,
  state,
  summary,
  until,
} from "./marks-runtime.js";
import { startFixture } from "./native-fixture.js";

export async function runDistractions({
  board,
  app,
  quality,
}: Awaited<ReturnType<typeof import("./marks-canvas.js").runCanvas>>) {
  // ---- G. Possible distractions ----------------------------------------------------------------
  // A foreign pop-up after the last action (the cua click above).
  const popupStatePath = resolve(dir, "popup.json");
  const area = (await readBoard()).window;
  const popup = await launchInBackground(
    popupApp,
    [
      "--popup",
      popupStatePath,
      String((await readBoard()).windowId),
      String(area.x + 200),
      String(area.y + 150),
      "440",
      "196",
    ],
    async () => (await readJSON<{ pid: number }>(popupStatePath)).pid,
  );
  launched.push(popup);
  await placed(popupStatePath, "popup");
  const popupOrder = assertBehindUser("pop-up shown", [board.pid, popup.pid]);
  const popupIndex = popupOrder.windows.findIndex(
    (item) => item.pid === popup.pid,
  );
  const boardIndex = popupOrder.windows.findIndex(
    (item) => item.pid === board.pid,
  );
  check(
    "pop-up: ordered over the fixture window, behind the user's app",
    popupIndex >= 0 && popupIndex < boardIndex,
    { popupIndex, boardIndex },
  );
  await Bun.sleep(300);
  const blockersReport = await call("macos_blockers", { app });
  const reported = (blockersReport.data.distractions ?? []) as Distraction[];
  const foreign = reported.find(
    (item) => item.kind === "foreign_window" && item.ownerPid === popup.pid,
  );
  check(
    "distractions: macos_blockers flags the foreign pop-up as a system lookalike",
    foreign?.systemLookalike === true &&
      foreign.appearedAfterLastAction === true &&
      foreign.note.startsWith("Possible distraction"),
    reported,
  );
  check(
    "distractions: the pop-up does not block the target",
    blockersReport.data.blocked === false,
    blockersReport.data.blockers,
  );
  const observed = await call("macos_observe", { app });
  const observedList = (observed.data.distractions ?? []) as Distraction[];
  check(
    "distractions: observations list the pop-up in both forms",
    observedList.some((item) => item.ownerPid === popup.pid) &&
      observed.text.includes("possible distractions"),
    observedList,
  );
  // Another action adds the pop-up to the baseline; it stays flagged.
  const capture = await observeMarks(app, { marks: { annotate: false } });
  const cancel = (await readBoard()).controls.find(
    (control) => control.key === "button-cancel",
  );
  const cancelMark = capture.observation.marks?.items.find(
    (item) => cancel && inside(cancel.rect, centre(item.bounds)),
  );
  if (cancelMark)
    await call("macos_click", {
      observationId: capture.observation.observationId,
      markId: cancelMark.id,
    });
  const sticky = (await call("macos_observe", { app })).data
    .distractions as Distraction[];
  check(
    "distractions: a flagged pop-up stays flagged after the next action",
    (sticky ?? []).some(
      (item) => item.ownerPid === popup.pid && item.flaggedEarlier === true,
    ),
    sticky,
  );
  const popupState = await readJSON<{ clicks: unknown[] }>(popupStatePath);
  check(
    "distractions: nothing clicked the pop-up",
    popupState.clicks.length === 0,
  );
  popup.kill();
  await popup.exited;
  // The target's own lookalike overlay.
  await command(boardStatePath, "overlay");
  await until(readBoard, (value) => value.overlay !== null, 3000);
  await placed(boardStatePath, "overlay");
  assertBehindUser("in-app overlay shown", [board.pid]);
  await Bun.sleep(300);
  const withOverlay = await call("macos_observe", { app });
  const inApp = ((withOverlay.data.distractions ?? []) as Distraction[]).find(
    (item) => item.kind === "in_app_window",
  );
  check(
    "distractions: the in-app system-dialog lookalike is flagged",
    inApp?.systemLookalike === true &&
      (inApp.buttons ?? []).includes("Install Now"),
    withOverlay.data.distractions,
  );
  await command(boardStatePath, "close-overlay");
  await until(readBoard, (value) => value.overlay === null, 3000);
  // A normal sheet is a blocker, not a distraction.
  await command(boardStatePath, "sheet");
  await until(readBoard, (value) => value.sheetOpen, 3000);
  await placed(boardStatePath, "sheet");
  assertBehindUser("sheet shown", [board.pid]);
  const withSheet = await call("macos_observe", { app, includeBlockers: true });
  const sheetBlockers = (
    (withSheet.data.blockers ?? []) as { kind: string }[]
  ).map((item) => item.kind);
  check(
    "distractions: a normal sheet is reported as a blocker and not as a distraction",
    sheetBlockers.includes("app_sheet") &&
      !((withSheet.data.distractions ?? []) as Distraction[]).some(
        (item) => item.ownerPid === board.pid,
      ),
    { blockers: sheetBlockers, distractions: withSheet.data.distractions },
  );
  await command(boardStatePath, "close-sheet");
  await until(readBoard, (value) => !value.sheetOpen, 3000);
  // A fake alert drawn in pixels only: the marks capture flags its text.
  await command(boardStatePath, "draw-alert");
  await until(readBoard, (value) => value.events.includes("draw-alert"), 3000);
  await Bun.sleep(300);
  const drawn = await observeMarks(app);
  await writeFile(
    resolve(dir, "marks-board-fake-alert.png"),
    Buffer.from(drawn.image?.data ?? "", "base64"),
  );
  check(
    "distractions: a pixel-only fake alert is flagged by the marks capture",
    (drawn.observation.marks?.possibleDistraction?.markIds.length ?? 0) > 0,
    drawn.observation.marks?.possibleDistraction,
  );
  await command(boardStatePath, "clear-alert");

  // ---- H. AX quality on rich and small AppKit windows ----------------------------------------
  const appKit = await startFixture(appKitFixture, resolve(dir, "appkit"));
  launched.push(appKit.app);
  await appKit.until((value) => typeof value.pid === "number", 5000);
  if (state.vmDesk) {
    summary.appKitDesk = (
      await call("macos_agent_desk", {
        action: "move",
        app: String(appKit.pid),
      })
    ).data;
  }
  await Bun.sleep(500);
  assertBehindUser("AppKit fixture launched", [appKit.pid]);
  const appKitQuality = (
    await call("macos_observe", { app: String(appKit.pid) })
  ).data.axQuality as Quality;
  check(
    "appkit fixture: axQuality rich with route ax",
    appKitQuality?.level === "rich" && appKitQuality.route === "ax",
    appKitQuality,
  );
  summary.axQuality = { canvas: quality, appKitFixture: appKitQuality };
}
