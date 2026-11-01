import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { productLaunch } from "../scripts/product-entrypoints.js";
import type { Assertion } from "./activity.js";
import {
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { removeStoppedSocket, waitForConsentSettled } from "./test-worker.js";
export async function phase4(suiteContext: {
  axTrusted: boolean;
  timelineAx: typeof import("./activity.js").timelineAx;
  workerPid: typeof import("./activity.js").workerPid;
  check: typeof import("./activity.js").check;
  countA: number;
  store: typeof import("./activity.js").store;
  until: typeof import("./activity.js").until;
  sessionA: string;
  mode: typeof import("./activity.js").mode;
  storeEntries: typeof import("./activity.js").storeEntries;
  workerRequest: typeof import("./activity.js").workerRequest;
  activity: typeof import("./activity.js").activity;
  agentA: Client;
  secretsOnDisk: typeof import("./activity.js").secretsOnDisk;
  frontBefore: import("../e2e/focus-guard").FrontmostApp;
  call: typeof import("./activity.js").call;
  root: typeof import("./activity.js").root;
  fixtureId: typeof import("./activity.js").fixtureId;
  socket: typeof import("./activity.js").socket;
  settings: typeof import("./activity.js").settings;
  observe: typeof import("./activity.js").observe;
  field: typeof import("./activity.js").field;
  blocked: typeof import("./activity.js").blocked;
  press: typeof import("./activity.js").press;
  own: () => Assertion[];
  assertions: typeof import("./activity.js").assertions;
  clients: typeof import("./activity.js").clients;
  dir: typeof import("./activity.js").dir;
  reduceMotionStore: typeof import("./activity.js").reduceMotionStore;
  fixtureState: typeof import("./activity.js").fixtureState;
}) {
  const {
    axTrusted,
    timelineAx,
    check,
    countA,
    store,
    until,
    sessionA,
    mode,
    storeEntries,
    workerRequest,
    activity,
    agentA,
    secretsOnDisk,
    frontBefore,
    call,
    root,
    fixtureId,
    socket,
    settings,
    observe,
    field,
    blocked,
    press,
    own,
    assertions,
    clients,
    dir,
    reduceMotionStore,
    fixtureState,
  } = suiteContext;

  if (axTrusted) {
    const filteredAx = timelineAx(String(suiteContext.workerPid), "rows");
    check(
      "Accessibility sees the filtered rows",
      filteredAx.count === `${countA} actions`,
      filteredAx,
    );
    const exported = timelineAx(
      String(suiteContext.workerPid),
      "press",
      "Export…",
    );
    const exportPath = resolve(store, "export.json");
    const exportReady = await until(
      () => existsSync(exportPath),
      (value) => value,
      3000,
    );
    const document = exportReady.ok
      ? (JSON.parse(await readFile(exportPath, "utf8")) as {
          entries: Record<string, unknown>[];
        })
      : { entries: [] };
    check(
      "Export JSON writes the shown rows to a 0600 file",
      exported.pressed === true &&
        document.entries.length === countA &&
        document.entries.every((entry) => entry.session === sessionA) &&
        (await mode(exportPath)) === 0o600,
      { pressed: exported.pressed, entries: document.entries.length },
    );
    const clear = timelineAx(
      String(suiteContext.workerPid),
      "press",
      "Clear History…",
    );
    const confirm = timelineAx(
      String(suiteContext.workerPid),
      "press-sheet",
      "Clear History",
    );
    const cleared = await until(
      storeEntries,
      (value) => value.length === 0,
      4000,
    );
    const clearedReadback = await until(
      async () => ({
        state: await workerRequest("activity", { operation: "window_state" }),
        entries: (await activity(agentA)).entries,
      }),
      (value) => value.state.result?.rows === 0 && value.entries.length === 0,
    );
    check(
      "Clear History (after confirmation) empties the store, its file and the window",
      clear.pressed === true &&
        confirm.pressed === true &&
        cleared.ok &&
        (await stat(resolve(store, "timeline.jsonl"))).size === 0 &&
        clearedReadback.ok,
      { clear, confirm, readback: clearedReadback.value },
    );
    check(
      "the export holds no secret either",
      (await secretsOnDisk(store)).length === 0,
    );
  }
  await workerRequest("activity", { operation: "close_window" });
  const frontAfter = frontmostApp();
  check(
    "opening and using the Timeline window did not change the frontmost app",
    frontAfter.pid === frontBefore.pid ||
      !/macos-computer-use/.test(frontAfter.bundleId),
    { frontBefore, frontAfter },
  );
  const notAgent = await call(agentA, "macos_activity", { limit: 5 });
  check(
    "agents have no way to clear or export history",
    notAgent.ok &&
      (await workerRequest("activity", { operation: "clear" })).ok === false,
  );

  // ---------- the mcu CLI records its own summary ----------
  const selectedCli = productLaunch(root, "cli", {
    ...process.env,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
  });
  const beforeCli = await fixtureState();
  const cli = spawnSync(
    selectedCli.command,
    [
      ...selectedCli.args,
      "click",
      fixtureId,
      "--title",
      "Press B",
      "--no-launch",
      "--summary",
      "Presses B through mcu",
    ],
    {
      encoding: "utf8",
      env: selectedCli.env,
    },
  );
  // The journal can expose the acting row before the off-thread completed write lands.
  const completedCli = await until(storeEntries, (rows) =>
    rows.some(
      (entry) =>
        entry.summary === "Presses B through mcu" &&
        entry.state === "finished" &&
        entry.outcome === "success",
    ),
  );
  const cliEntry = completedCli.value.find(
    (entry) => entry.summary === "Presses B through mcu",
  );
  const cliEffect = await until(
    fixtureState,
    (value) => value.presses?.[1] === (beforeCli.presses?.[1] ?? -1000) + 1,
  );
  check(
    "mcu --summary lands in the timeline under the mcu client",
    cli.status === 0 &&
      completedCli.ok &&
      cliEffect.ok &&
      cliEntry?.client === "mcu" &&
      cliEntry.operation === "click" &&
      cliEntry.outcome === "success",
    {
      exit: cli.status,
      stderr: cli.stderr.slice(-400),
      entry: cliEntry,
      beforeCli,
      afterCli: cliEffect.value,
    },
  );

  // ---------- retention by count ----------
  await settings({ maxEntries: 20 });
  const retentionActions: boolean[] = [];
  for (let step = 0; step < 25; step++) {
    const current = await observe(agentA);
    const result = await call(agentA, "macos_set_value", {
      observationId: current.observationId,
      elementId: field(current.elements, "B"),
      text: `retention ${step}`,
      summary: `Retention step ${step}`,
    });
    retentionActions.push(result.ok);
  }
  const finalValue = await until(
    fixtureState,
    (value) => value.values?.[1] === "retention 24",
  );
  const retained = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Retention step 24"),
    )
  ).value;
  const listed = (await activity(agentA)).entries.map((entry) => entry.summary);
  check(
    "the store keeps at most the limit plus 10% and reads return the limit",
    retentionActions.every(Boolean) &&
      finalValue.ok &&
      retained.length <= 22 &&
      listed.length === 20 &&
      listed.includes("Retention step 24") &&
      !listed.includes("Retention step 0"),
    {
      file: retained.length,
      listed: listed.length,
      actions: retentionActions,
      fixture: finalValue.value,
    },
  );

  await settings({ enabled: false, maxEntries: 20 });
  const disabled = await until(
    async () => (await workerRequest("feedback")).result,
    (value) =>
      (value?.settings as { enabled?: boolean } | undefined)?.enabled === false,
  );
  const disabledAction = await press(
    agentA,
    "Press A",
    "Must not be recorded while disabled",
  );
  await sleepForJournal();
  const disabledRows = (await activity(agentA)).entries;
  check(
    "disabling recording retains old history but excludes new actions",
    disabled.ok &&
      disabledAction.ok &&
      disabledRows.some((entry) => entry.summary === "Retention step 24") &&
      !disabledRows.some(
        (entry) => entry.summary === "Must not be recorded while disabled",
      ) &&
      !(await storeEntries()).some(
        (entry) => entry.summary === "Must not be recorded while disabled",
      ),
    {
      settings: disabled.value?.settings,
      summaries: disabledRows.map((entry) => entry.summary),
    },
  );
  await settings({ enabled: true, maxEntries: 20 });
  const enabled = await until(
    async () => (await workerRequest("feedback")).result,
    (value) =>
      (value?.settings as { enabled?: boolean } | undefined)?.enabled === true,
  );
  const enabledAction = await press(
    agentA,
    "Press A",
    "Recorded after enabling",
  );
  const enabledRows = await until(
    async () => (await activity(agentA)).entries,
    (rows) => rows.some((entry) => entry.summary === "Recorded after enabling"),
  );
  check(
    "re-enabling records later actions without backfilling the disabled interval",
    enabled.ok &&
      enabledAction.ok &&
      enabledRows.ok &&
      !enabledRows.value.some(
        (entry) => entry.summary === "Must not be recorded while disabled",
      ),
    enabledRows.value.map((entry) => entry.summary),
  );

  // ---------- Stop releases the assertion (opens the status-item menu: foreground runs only) ----------
  if (!foregroundTests)
    blocked.push({
      check: "Stop all computer use releases the assertion",
      reason: `${foregroundSkipReason} (presses the status-item menu, whose tracking receives the user's input)`,
    });
  else {
    const menuControl = resolve(root, "build/MenuControl");
    execFileSync("xcrun", [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      resolve(root, "e2e/MenuControl.swift"),
      "-o",
      menuControl,
    ]);
    signForTests(menuControl);
    await press(agentA, "Press A", "Acts before Stop");
    const held = own().some(
      (item) => item.type === "PreventUserIdleSystemSleep",
    );
    const menu = (title: string) =>
      JSON.parse(
        spawnSync(menuControl, [title, String(suiteContext.workerPid)], {
          encoding: "utf8",
          timeout: 8000,
        }).stdout || "{}",
      ) as {
        pressed?: boolean;
        closed?: boolean;
        uncertain?: boolean;
        error?: string;
      };
    const stopped = menu("Stop all computer use");
    const releasedByStop = await until(
      () => own(),
      (value) => value.length === 0,
      4000,
    );
    const stoppedState = await until(
      async () => (await workerRequest("feedback")).result ?? {},
      (value) =>
        value.paused === true &&
        value.stoppedAll === true &&
        (value.operatorActionProbe as { last?: string } | undefined)?.last ===
          "stop",
      4000,
    );
    // Do not send Resume when Stop's result is uncertain; an AX press alone is not readback.
    const resumed =
      stopped.pressed === true &&
      stopped.closed === true &&
      stoppedState.ok &&
      releasedByStop.ok
        ? menu("Resume computer use")
        : {
            pressed: false,
            closed: false,
            uncertain: true,
            error: "stop_unconfirmed",
          };
    const resumedState = await until(
      async () => (await workerRequest("feedback")).result ?? {},
      (value) =>
        value.paused === false &&
        value.stoppedAll === false &&
        (value.operatorActionProbe as { last?: string } | undefined)?.last ===
          "resume",
      4000,
    );
    const beforeResumeAction = (await fixtureState()).presses?.[0] ?? -1000;
    const afterResumeAction =
      resumed.pressed === true && resumed.closed === true && resumedState.ok
        ? await press(agentA, "Press A", "Acts after Resume")
        : undefined;
    const resumedEffect = await until(
      fixtureState,
      (value) => value.presses?.[0] === beforeResumeAction + 1,
      2000,
    );
    const confirmedResume =
      resumed.pressed === true &&
      resumed.closed === true &&
      resumedState.ok &&
      afterResumeAction?.ok === true &&
      resumedEffect.ok;
    check(
      "Stop all computer use releases the assertion",
      held &&
        stopped.pressed === true &&
        stopped.closed === true &&
        releasedByStop.ok &&
        stoppedState.ok &&
        confirmedResume,
      {
        held,
        stopped,
        resumed,
        after: releasedByStop.value,
        stoppedState: stoppedState.value,
        resumedState: resumedState.value,
        resumeAction: afterResumeAction?.error,
        resumedFixture: resumedEffect.value,
      },
    );
    if (!confirmedResume) {
      for (const client of clients.splice(0))
        await client.close().catch(() => {});
      const lifecycle = (): Record<string, unknown> => {
        const result = spawnSync(
          selectedCli.command,
          [...selectedCli.args, "status", "--json", "--no-launch"],
          { encoding: "utf8", env: selectedCli.env, timeout: 3000 },
        );
        try {
          return JSON.parse(result.stdout).data as Record<string, unknown>;
        } catch {
          return { exit: result.status, stderr: result.stderr.slice(-300) };
        }
      };
      const drained = await until(
        lifecycle,
        (value) => value.busy === false && value.activeSessions === 0,
        5000,
      );
      check(
        "closed Activity clients release their private engine",
        drained.ok,
        drained.value,
      );
      throw new Error(
        `Resume was pressed without confirmed state change; lifecycle=${JSON.stringify(drained.value)}`,
      );
    }
  }

  // ---------- a crashed worker holds no assertion ----------
  await press(agentA, "Press A", "Acts before the crash test");
  const beforeCrash = own();
  await waitForConsentSettled(
    async () => (await workerRequest("permissions")).result ?? {},
  );
  process.kill(suiteContext.workerPid, "SIGKILL");
  const dead = await until(
    () => {
      try {
        process.kill(suiteContext.workerPid, 0);
        return false;
      } catch {
        return true;
      }
    },
    (value) => value,
    5000,
  );
  const afterCrash = await until(
    () => assertions().filter((item) => item.pid === suiteContext.workerPid),
    (value) => value.length === 0,
    6000,
  );
  check(
    "powerd drops a crashed worker's assertion",
    beforeCrash.some((item) => item.type === "PreventUserIdleSystemSleep") &&
      dead.ok &&
      afterCrash.ok,
    { beforeCrash, afterCrash: afterCrash.value },
  );
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  await removeStoppedSocket(socket, () => workerRequest("permissions"));

  // A separate private app will refuse this linked store while still accepting actions.
  const linkTarget = resolve(dir, "link-target");
  await mkdir(linkTarget, { recursive: true });
  await symlink(linkTarget, reduceMotionStore);
  return { linkTarget };
}

async function sleepForJournal() {
  await new Promise((done) => setTimeout(done, 250));
}
