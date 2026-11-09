import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertUserFocusKept } from "./focus-guard.js";
import { runCanvas } from "./marks-canvas.js";
import { runDistractions } from "./marks-distractions.js";
import { runElectronScenario } from "./marks-electron-scenario.js";
import {
  assertBehindUser,
  call,
  check,
  checks,
  client,
  dir,
  electron,
  fixtureBinaries,
  focusAtStart,
  lsof,
  quitFixtures,
  readRetries,
  readWindowOrder,
  records,
  stamp,
  stopWorker,
  summary,
  unverified,
  watch,
  windowOrderChecks,
  workerApp,
} from "./marks-runtime.js";

let status: "passed" | "failed" | "blocked" = "failed";
let blockedReason: string | undefined;
unverified.push({
  step: "electron on the Agent Desk",
  reason:
    "Agent Desk is excluded from this release. The strict scenario is retained in marks-agent-desk-deferred.ts.",
});
try {
  const permission = (await call("macos_permissions", {})).data;
  summary.permissions = {
    accessibility: permission.accessibility,
    screenRecording: permission.screenRecording,
    buildId: permission.buildId,
    stagedWorker: workerApp,
  };
  if (
    permission.accessibility !== true ||
    permission.screenRecording !== true
  ) {
    status = "blocked";
    blockedReason =
      "The staged worker lacks Accessibility or Screen Recording; marks UI verification cannot run.";
    throw new Error(blockedReason);
  }
  const physicalStart = readWindowOrder();
  const workerPid = permission.pid as number;

  const canvas = await runCanvas();
  await runDistractions(canvas);
  await runElectronScenario();
  const { board } = canvas;
  // ---- J. Privacy, focus, window order ---------------------------------------------------------
  assertBehindUser("end of suite", [board.pid]);
  const sockets = lsof(workerPid);
  check("worker opened no internet sockets", sockets === "", sockets);
  const focus = assertUserFocusKept(focusAtStart, "marks suite");
  summary.focus = { start: focusAtStart, ...focus };
  const physicalEnd = readWindowOrder();
  check(
    "marks: physical-display foreground and pointer are unchanged",
    physicalStart.frontmostPid === physicalEnd.frontmostPid &&
      physicalStart.pointer.x === physicalEnd.pointer.x &&
      physicalStart.pointer.y === physicalEnd.pointer.y,
    { before: physicalStart.pointer, after: physicalEnd.pointer },
  );
  status = checks.every((item) => item.passed) ? "passed" : "failed";
} catch (error) {
  if (status !== "blocked") {
    status = "failed";
    checks.push({
      name: "suite completed",
      passed: false,
      detail: String(error),
    });
    console.error(error);
  }
} finally {
  quitFixtures();
  const fixturePids = () =>
    [
      ...fixtureBinaries,
      ...("blocked" in electron ? [] : [`${electron.app}/Contents/MacOS/`]),
    ]
      .map((binary) =>
        spawnSync("pgrep", ["-f", binary], { encoding: "utf8" }).stdout.trim(),
      )
      .filter(Boolean);
  // Electron needs more than half a second to quit after SIGTERM (2026-11-08: it outlived the
  // check and covered the next suite's windows). Give every fixture up to 5 s to quit by itself.
  const quitBy = Date.now() + 5000;
  while (fixturePids().length && Date.now() < quitBy) await Bun.sleep(200);
  const leftovers = fixturePids();
  checks.push({
    name: "every fixture process quit",
    passed: leftovers.length === 0,
    ...(leftovers.length ? { detail: leftovers } : {}),
  });
  // A failed check above is recorded; a fixture still running must not leak into the next suite.
  if (leftovers.length) quitFixtures("SIGKILL");
  const seen = await watch.stop();
  await writeFile(
    resolve(dir, "prompt-watch.json"),
    `${JSON.stringify(seen, null, 2)}\n`,
  );
  checks.push(
    {
      name: "the screen watcher ran for the whole suite",
      passed: seen.started,
    },
    {
      name: "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
      passed: seen.prompts.length === 0,
      ...(seen.prompts.length ? { detail: seen.prompts } : {}),
    },
    {
      name: "no worker setup window appeared",
      passed: seen.setupWindows.length === 0,
      ...(seen.setupWindows.length ? { detail: seen.setupWindows } : {}),
    },
  );
  if (
    status === "passed" &&
    (leftovers.length ||
      !seen.started ||
      seen.prompts.length ||
      seen.setupWindows.length)
  )
    status = "failed";
  summary.windowOrder = {
    rule: "no fixture window overlaps a window of the user's frontmost app that sits behind it, and no fixture is frontmost (on-screen list, normal level)",
    checks: windowOrderChecks.length,
    violations: windowOrderChecks.filter((item) => (item.ahead as number) > 0)
      .length,
  };
  await client.close().catch(() => {});
  const worker = await stopWorker().catch((error) => ({
    stopped: false,
    error: String(error),
  }));
  checks.push({
    name: "the suite's worker stopped and its socket was removed",
    passed: worker.stopped,
    detail: worker,
  });
  if (!worker.stopped && status === "passed") status = "failed";
  const passed = checks.filter((item) => item.passed).length;
  const failed = checks.length - passed;
  const result = {
    suite: "marks",
    status,
    blockedReason,
    passed,
    failed,
    checks,
    unverified,
    windowOrderChecks,
    readRetries,
    readWindowOrder,
    summary,
    records,
    finishedAt: new Date().toISOString(),
  };
  await writeFile(resolve(dir, "result.json"), JSON.stringify(result, null, 2));
  const detection = summary.detection as
    | { accuracy?: number; controls?: number; marked?: number }
    | undefined;
  const clicks = summary.clicks as
    | { accuracy?: number; clickable?: number }
    | undefined;
  await writeFile(
    resolve(dir, "summary.md"),
    [
      `# marks suite ${stamp}`,
      "",
      `status: ${status}${blockedReason ? ` (${blockedReason})` : ""}; ${passed} passed, ${failed} failed`,
      "",
      `detection: ${detection?.marked}/${detection?.controls} drawn controls marked exactly once (${detection?.accuracy})`,
      `clicks: ${clicks?.clickable}/${detection?.controls} clicked through their mark (${clicks?.accuracy})`,
      `mark accuracy: ${JSON.stringify(summary.markAccuracy)}`,
      `payload: ${JSON.stringify(summary.payload)}`,
      "",
      ...checks.map(
        (item) => `- ${item.passed ? "PASS" : "FAIL"} ${item.name}`,
      ),
      "",
      ...unverified.map((item) => `- UNVERIFIED ${item.step}: ${item.reason}`),
    ].join("\n"),
  );
  console.log(`${status}: ${passed} passed, ${failed} failed → ${dir}`);
  process.exit(status === "passed" ? 0 : status === "blocked" ? 2 : 1);
}
