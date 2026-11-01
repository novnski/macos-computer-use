import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { frontmostApp } from "./focus-guard.js";
export async function phase3(suiteContext: {
  permissions: Record<string, unknown>;
  blocked: typeof import("./activity.js").blocked;
  settings: typeof import("./activity.js").settings;
  press: typeof import("./activity.js").press;
  agentA: Client;
  until: typeof import("./activity.js").until;
  storeEntries: typeof import("./activity.js").storeEntries;
  store: typeof import("./activity.js").store;
  dir: typeof import("./activity.js").dir;
  check: typeof import("./activity.js").check;
  mode: typeof import("./activity.js").mode;
  activity: typeof import("./activity.js").activity;
  workerRequest: typeof import("./activity.js").workerRequest;
  assertions: typeof import("./activity.js").assertions;
  workerPid: typeof import("./activity.js").workerPid;
  feedback: typeof import("./activity.js").feedback;
  evidence: typeof import("./activity.js").evidence;
  call: typeof import("./activity.js").call;
  agentB: Client;
  sessionA: string;
  sessionB: string;
  sleep: typeof import("./activity.js").sleep;
  timelineAx: typeof import("./activity.js").timelineAx;
}) {
  const {
    permissions,
    blocked,
    settings,
    press,
    agentA,
    until,
    storeEntries,
    store,
    dir,
    check,
    mode,
    activity,
    workerRequest,
    assertions,
    feedback,
    evidence,
    call,
    agentB,
    sessionA,
    sessionB,
    sleep,
    timelineAx,
  } = suiteContext;

  // ---------- optional thumbnails ----------
  if (permissions.screenRecording !== true)
    blocked.push({
      check: "thumbnails",
      reason: "the test worker has no Screen Recording permission",
    });
  else {
    await settings({ thumbnails: true });
    const thumbnailEnabled = await until(
      () => feedback(agentA),
      (value) =>
        value.settings.thumbnails === true &&
        (value.activity as { thumbnails?: boolean }).thumbnails === true,
      5000,
    );
    // Old actions must never acquire screenshots retroactively when the user opts in.
    await sleep(1200);
    const oldFiles = await readdir(resolve(store, "thumbnails"));
    check(
      "enabling thumbnails does not capture earlier actions",
      thumbnailEnabled.ok && oldFiles.length === 0,
      { settings: thumbnailEnabled.value.settings, files: oldFiles },
    );
    await press(agentA, "Press A", "Presses A with thumbnails on");
    const entryId = String(
      (
        await until(storeEntries, (rows) =>
          rows.some(
            (entry) => entry.summary === "Presses A with thumbnails on",
          ),
        )
      ).value.find((entry) => entry.summary === "Presses A with thumbnails on")
        ?.id,
    );
    const thumbnail = resolve(store, `thumbnails/${entryId}.jpg`);
    const appeared = await until(
      () => existsSync(thumbnail),
      (value) => value,
      5000,
    );
    const size = appeared.ok
      ? execFileSync(
          "sips",
          ["-g", "pixelWidth", "-g", "pixelHeight", thumbnail],
          { encoding: "utf8" },
        )
      : "";
    const [width, height] = [
      Number(size.match(/pixelWidth: (\d+)/)?.[1]),
      Number(size.match(/pixelHeight: (\d+)/)?.[1]),
    ];
    if (appeared.ok) await copyFile(thumbnail, resolve(dir, "thumbnail.jpg"));
    const thumbnailStatus = (await feedback(agentA)).activity;
    check(
      "with thumbnails on, a low-resolution 0600 JPEG of the target window is saved",
      appeared.ok &&
        Math.max(width, height) <= 320 &&
        width > 0 &&
        (await mode(thumbnail)) === 0o600,
      {
        width,
        height,
        mode: (await mode(thumbnail)).toString(8),
        activity: thumbnailStatus,
      },
    );
    const listed = (
      await until(
        async () =>
          (
            await activity(agentA)
          ).entries.find(
            (entry) => entry.summary === "Presses A with thumbnails on",
          ),
        (entry) => entry?.thumbnail === `thumbnails/${entryId}.jpg`,
      )
    ).value;
    check(
      "macos_activity names the thumbnail file",
      listed?.thumbnail === `thumbnails/${entryId}.jpg`,
      listed,
    );
    await settings({ thumbnails: false });
    const thumbnailDisabled = await until(
      () => feedback(agentA),
      (value) =>
        value.settings.thumbnails === false &&
        (value.activity as { thumbnails?: boolean }).thumbnails === false,
    );
    const remaining = (
      await until(
        () => readdir(resolve(store, "thumbnails")),
        (names) => names.length === 0,
        3000,
      )
    ).value;
    const removedFromReadback = await until(
      async () =>
        (await activity(agentA)).entries.find(
          (entry) => entry.summary === "Presses A with thumbnails on",
        ),
      (entry) => !!entry && entry.thumbnail === undefined,
    );
    check(
      "turning thumbnails off deletes files and removes their session readback",
      thumbnailDisabled.ok && remaining.length === 0 && removedFromReadback.ok,
      { remaining, entry: removedFromReadback.value },
    );
  }

  // ---------- keep-awake ----------
  const own = () =>
    assertions().filter((item) => item.pid === suiteContext.workerPid);
  await press(agentA, "Press A", "Keeps the activity task active");
  await until(
    () => own(),
    (items) => items.some((item) => item.type === "PreventUserIdleSystemSleep"),
  );
  const during = own();
  const awake = (await feedback(agentA)).keepAwake;
  evidence.assertionsDuring = during;
  check(
    "an idle-system-sleep assertion is held during the task",
    during.some(
      (item) =>
        item.type === "PreventUserIdleSystemSleep" &&
        item.name === awake.assertionName,
    ) && awake.systemSleepPrevented,
    { during, awake },
  );
  check(
    "display sleep is not prevented by default",
    !during.some((item) => item.type === "PreventUserIdleDisplaySleep") &&
      !awake.displaySleepPrevented,
  );
  check(
    "the assertion name names no app or summary",
    !/Activity Fixture|Presses/.test(awake.assertionName),
    awake.assertionName,
  );
  const refused = await call(agentA, "js", {
    code: "try { await cua.keepDisplayAwake(true); nodeRepl.write('allowed') } catch (error) { nodeRepl.write(String(error.code) + ' ' + String(error.message)) }",
  });
  check(
    "a display request is refused unless the user's policy allows it",
    refused.text.includes("display_awake_not_allowed"),
    refused.text.slice(-300),
  );
  await settings({ displayAwakeAllowed: true });
  await until(
    () => feedback(agentA),
    (value) => value.settings.displayAwakeAllowed === true,
  );
  const allowed = await call(agentA, "js", {
    code: "nodeRepl.write(JSON.stringify(await cua.keepDisplayAwake(true)))",
  });
  const displayOn = own();
  check(
    "with the policy on, the caller's request keeps the display on",
    allowed.text.includes('"displaySleepPrevented":true') &&
      displayOn.some((item) => item.type === "PreventUserIdleDisplaySleep"),
    { text: allowed.text.slice(-300), displayOn },
  );
  await press(agentB, "Press B", "Keeps session B active");
  await call(agentA, "turn_ended", { hook_event_name: "Stop" });
  const afterA = (
    await until(
      () => feedback(agentB),
      (value) =>
        value.presence.visible.some(
          (notice) => notice.kind === "finish" && notice.session === sessionA,
        ) &&
        !value.cursors.some((cursor) => cursor.session === sessionA) &&
        value.cursors.some((cursor) => cursor.session === sessionB) &&
        !value.keepAwake.displaySleepPrevented,
    )
  ).value;
  const finishA = afterA.presence.visible.find(
    (notice) => notice.kind === "finish" && notice.session === sessionA,
  );
  check(
    "a completion notice follows the task's end",
    finishA?.text === "Activity Agent A finished using Activity Fixture",
    afterA.presence.visible,
  );
  check(
    "another session's task keeps the Mac awake; the ended task's display request is gone",
    own().some((item) => item.type === "PreventUserIdleSystemSleep") &&
      !own().some((item) => item.type === "PreventUserIdleDisplaySleep") &&
      !afterA.cursors.some((cursor) => cursor.session === sessionA) &&
      afterA.cursors.some((cursor) => cursor.session === sessionB),
    { assertions: own(), cursors: afterA.cursors },
  );
  await call(agentB, "turn_ended", { hook_event_name: "Stop" });
  const released = await until(
    () => own(),
    (value) => value.length === 0,
    4000,
  );
  check(
    "no assertion remains once every task ended",
    released.ok &&
      (await feedback(agentB)).keepAwake.systemSleepPrevented === false,
    released.value,
  );
  await press(agentA, "Press A", "Starts a new task");
  const newTask = (
    await until(
      () => feedback(agentA),
      (value) =>
        value.presence.visible.some(
          (notice) => notice.kind === "start" && notice.session === sessionA,
        ) && value.keepAwake.systemSleepPrevented,
    )
  ).value;
  check(
    "a new task shows a new notice and takes the assertion again",
    newTask.presence.visible.some(
      (notice) => notice.kind === "start" && notice.session === sessionA,
    ) && own().some((item) => item.type === "PreventUserIdleSystemSleep"),
    { visible: newTask.presence.visible, assertions: own() },
  );
  const idle = await until(
    async () => ({
      feedback: (await feedback(agentA)).keepAwake,
      assertions: own(),
    }),
    (value) => value.feedback.idleReleased && value.assertions.length === 0,
    12000,
  );
  check(
    "an idle task releases the assertion (E2E idle limit 6 s)",
    idle.ok,
    idle.value,
  );
  await press(agentA, "Press A", "Acts after the idle release");
  const retaken = await until(
    () => own(),
    (items) => items.some((item) => item.type === "PreventUserIdleSystemSleep"),
  );
  check("the next action takes the assertion again", retaken.ok, retaken.value);

  // ---------- Timeline window (test transport: behind other windows, no activation) ----------
  const frontBefore = frontmostApp();
  await sleep(200); // the last batch reaches the file
  const opened = await workerRequest("activity", { operation: "open_window" });
  const total = (await storeEntries()).length;
  check(
    "the Timeline window opens without becoming key",
    opened.result?.open === true &&
      opened.result?.isKey === false &&
      opened.result?.rows === total,
    { window: opened.result, total },
  );
  const ax = timelineAx(String(suiteContext.workerPid), "rows");
  evidence.timelineAX = ax;
  const axTrusted = ax.trusted === true;
  if (!axTrusted)
    blocked.push({
      check: "Timeline window through Accessibility",
      reason:
        "this test process has no Accessibility permission (TimelineAX reports trusted:false)",
    });
  else
    check(
      "Accessibility sees the Timeline table and its count",
      ax.window === true &&
        Number(ax.rows) > 0 &&
        ax.count === `${total} actions` &&
        ax.main === false,
      ax,
    );
  const countA = (await storeEntries()).filter(
    (entry) => entry.session === sessionA,
  ).length;
  const filtered = await workerRequest("activity", {
    operation: "filter_window",
    session: sessionA,
  });
  check(
    "filtering by session shows only that session",
    filtered.result?.rows === countA,
    { rows: filtered.result?.rows, countA },
  );
  return { own, frontBefore, axTrusted, countA };
}
