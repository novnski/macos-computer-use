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
      "Export JSON…",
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
    const clearedState = await workerRequest("activity", {
      operation: "window_state",
    });
    check(
      "Clear History (after confirmation) empties the store, its file and the window",
      clear.pressed === true &&
        confirm.pressed === true &&
        cleared.ok &&
        (await stat(resolve(store, "timeline.jsonl"))).size === 0 &&
        clearedState.result?.rows === 0 &&
        (await activity(agentA)).entries.length === 0,
      { clear, confirm, state: clearedState.result },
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
  const cliEntry = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Presses B through mcu"),
    )
  ).value.find((entry) => entry.summary === "Presses B through mcu");
  check(
    "mcu --summary lands in the timeline under the mcu client",
    cli.status === 0 &&
      cliEntry?.client === "mcu" &&
      cliEntry.operation === "click" &&
      cliEntry.outcome === "ok",
    { exit: cli.status, stderr: cli.stderr.slice(-400), entry: cliEntry },
  );

  // ---------- retention by count ----------
  await settings({ maxEntries: 20 });
  for (let step = 0; step < 25; step++) {
    const current = await observe(agentA);
    await call(agentA, "macos_set_value", {
      observationId: current.observationId,
      elementId: field(current.elements, "B"),
      text: `retention ${step}`,
      summary: `Retention step ${step}`,
    });
  }
  const retained = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Retention step 24"),
    )
  ).value;
  const listed = (await activity(agentA)).entries.map((entry) => entry.summary);
  check(
    "the store keeps at most the limit plus 10% and reads return the limit",
    retained.length <= 22 &&
      listed.length === 20 &&
      listed.includes("Retention step 24") &&
      !listed.includes("Retention step 0"),
    { file: retained.length, listed: listed.length },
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
        }).stdout || "{}",
      ) as { pressed?: boolean };
    const stopped = menu("Stop all computer use");
    const releasedByStop = await until(
      () => own(),
      (value) => value.length === 0,
      4000,
    );
    const resumed = menu("Resume computer use");
    const resumedState = await until(
      async () => (await workerRequest("feedback")).result ?? {},
      (value) => value.paused === false,
      4000,
    );
    check(
      "Stop all computer use releases the assertion",
      held &&
        stopped.pressed === true &&
        releasedByStop.ok &&
        resumed.pressed === true &&
        resumedState.ok,
      {
        held,
        stopped,
        resumed,
        after: releasedByStop.value,
        paused: resumedState.value.paused,
      },
    );
    if (!resumedState.ok)
      throw new Error(
        "Resume was pressed but the worker did not report paused=false",
      );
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

  // ---------- Reduce Motion (simulated: system settings are never changed) ----------
  // Its store path is a symbolic link: the worker refuses it, reports why and still acts.
  const linkTarget = resolve(dir, "link-target");
  await mkdir(linkTarget, { recursive: true });
  await symlink(linkTarget, reduceMotionStore);
  return { linkTarget };
}
