import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { productRuntime } from "./product-entrypoints.js";
import {
  acceptedReleaseScope,
  suiteSurface,
} from "./retained-suite-coverage.js";
import {
  artifactPolicyEnvironment,
  checkArtifactCapacity,
  checkRunMetadata,
  markArtifactRun,
  verifyArtifactSnapshot,
} from "./vm-artifacts.js";
import { fresh } from "./vm-e2e-fresh.js";
import {
  captureReadinessResult,
  command,
  configuredDisplay,
  guest,
  guestRepo,
  nativeDistributionSession,
  out,
  rest,
  root,
  shared,
  stagedPerformanceEnvironment,
  standaloneHelperDriver,
  start,
  status,
  sync,
  tart,
  tools,
  vm,
} from "./vm-e2e-host.js";
import { allSuites, ordinarySuites, uniqueSuites } from "./vm-e2e-suites.js";
import { approveCapture, pinDisplay } from "./vm-e2e-swift.js";
import {
  marksAwareSuiteLine,
  marksSupervisorGrace,
} from "./vm-marks-foreground.js";
import { resetTerminalWindows } from "./vm-terminal-session.js";
import { timed, timedSync, vmPhases } from "./vm-timing.js";

/**
 * Runs a script through the guest's Terminal, so every helper a suite starts (event injectors,
 * AX probes, screencapture) has Terminal as its responsible app; Terminal and macOS Computer Use
 * Worker are the only apps that need the one-time grant. Waits for the script's DONE marker.
 */
function stopTerminal(stamp: string) {
  const command = `${shared}/out/${stamp}/run.command`;
  const pattern = command.replace(".", "[.]");
  guest(
    `
root=$(pgrep -f '^/bin/zsh ${pattern}$' | head -1)
frontier="$root"; all="$root"
while [[ -n "$frontier" ]]; do
  next=""
  for pid in \${(z)frontier}; do
    kids=$(pgrep -P "$pid")
    next="$next $kids"
  done
  frontier="$next"; all="$all $next"
done
extras=$(ps -axo pid=,command= | awk -v self=$$ '$1 != self && (index($0, "/Library/Caches/macos-computer-use/vm-helpers/") || index($0, "/macos-computer-use/build/") || index($0, "/macos-computer-use/artifacts/") || index($0, "/macos-computer-use/test-worker/") || index($0, "/macos-computer-use/dist/server.js") || index($0, "/macos-computer-use/dist/gateway.js")) { print $1 }')
targets="$all $extras"
${marksSupervisorGrace}
for pid in \${(z)targets}; do
  kill -TERM "$pid" 2>/dev/null || true
done
sleep "$mcu_marks_grace"
for pid in \${(z)targets}; do
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
done
`.trim(),
    { allowFailure: true, timeoutMs: 10_000 },
  );
}

async function terminal(stamp: string, body: string[], timeoutMs: number) {
  const dir = resolve(out, stamp);
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, "approve.swift"), approveCapture);
  await writeFile(resolve(dir, "display.swift"), pinDisplay);
  const file = resolve(dir, "run.command");
  await writeFile(
    file,
    [
      "#!/bin/zsh",
      tools,
      "export MACOS_COMPUTER_USE_E2E_VM=1",
      ...Object.entries(stagedPerformanceEnvironment).map(
        ([key, value]) => `export ${key}='${value.replaceAll("'", "'\\''")}'`,
      ),
      `export MACOS_COMPUTER_USE_E2E_RUNTIME=${productRuntime()}`,
      ...body,
      `touch "${shared}/out/${stamp}/DONE"`,
      "exit",
    ].join("\n"),
    { mode: 0o755 },
  );
  let interrupted: NodeJS.Signals | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = signal;
    stopTerminal(stamp);
  };
  const sigint = () => interrupt("SIGINT");
  const sigterm = () => interrupt("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  try {
    console.log(resetTerminalWindows());
    guest(`open -a Terminal "${shared}/out/${stamp}/run.command"`);
    const deadline = Date.now() + timeoutMs;
    let nextGuard = 0;
    while (!existsSync(resolve(dir, "DONE"))) {
      try {
        if (Date.now() >= nextGuard) {
          await checkRunMetadata(dir);
          nextGuard = Date.now() + 5000;
        }
      } catch (error) {
        stopTerminal(stamp);
        throw error;
      }
      if (interrupted)
        throw new Error(`${stamp} interrupted by ${interrupted}`);
      if (Date.now() > deadline) {
        stopTerminal(stamp);
        throw new Error(`${stamp} did not finish in time`);
      }
      await Bun.sleep(1000);
    }
    if (interrupted) throw new Error(`${stamp} interrupted by ${interrupted}`);
  } finally {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  }
  return dir;
}

async function run(selected: string[]) {
  const [displayWidth, displayHeight] = configuredDisplay();
  const names = selected.length ? uniqueSuites(selected) : ordinarySuites();
  const rustForegroundSuites =
    productRuntime() === "rust" &&
    names.some((name) =>
      ["native-actions", "system-ui", "agent-desk-guard"].includes(name),
    );
  for (const name of names)
    if (!Object.hasOwn(allSuites, name))
      throw new Error(`Unknown suite ${name}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const exchangeDirectory = resolve(out, stamp);
  await markArtifactRun(exchangeDirectory);
  try {
    fresh(guest, guestRepo, `${shared}/out/${stamp}/lifecycle-pre-fresh.json`);
  } catch (error) {
    await writeFile(
      resolve(exchangeDirectory, "summary.json"),
      JSON.stringify(
        {
          vm,
          outcome: "failed",
          complete: false,
          phase: "fresh",
          expectedSuites: names,
          error: String(error),
          cleanupEvidence: "lifecycle-pre-fresh.json",
        },
        null,
        2,
      ),
    );
    throw error;
  }
  const logs = `"${shared}/out/${stamp}"`;
  const dir = await terminal(
    stamp,
    [
      // Legacy baseline keeps its existing guest-only setting; Rust uses a private file below.
      ...(productRuntime() === "legacy-baseline"
        ? [
            "defaults write dev.novnski.macos-computer-use.worker ForegroundPolicy always",
          ]
        : []),
      ...(rustForegroundSuites
        ? [
            `mcu_fg_dir=$(mktemp -d "\${TMPDIR:-/tmp}/mcu-e2e-foreground.XXXXXXXX") || { touch ${logs}/DONE; exit 1; }`,
            `trap 'rm -rf -- "$mcu_fg_dir"' EXIT`,
            `chmod 700 "$mcu_fg_dir" && [[ "$(stat -f %u "$mcu_fg_dir")" == "$(id -u)" ]] || { touch ${logs}/DONE; exit 1; }`,
            `for suite in native-actions system-ui agent-desk-guard; do mcu_fg_file="$mcu_fg_dir/$suite.json"; (umask 077; print -r -- '{"mode":"always","idleSeconds":30}' > "$mcu_fg_file") && chmod 600 "$mcu_fg_file" || { touch ${logs}/DONE; exit 1; }; done`,
          ]
        : []),
      `cd ${guestRepo}`,
      "export MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
      "export MACOS_COMPUTER_USE_E2E_VM=1",
      ...(process.env.MACOS_COMPUTER_USE_MARKS_DIAGNOSTICS === "1"
        ? ["export MACOS_COMPUTER_USE_MARKS_DIAGNOSTICS=1"]
        : []),
      ...(process.env.MACOS_COMPUTER_USE_E2E_SESSION_TAP_ALL === "1"
        ? ["export MACOS_COMPUTER_USE_E2E_SESSION_TAP_ALL=1"]
        : []),
      ...(process.env.MACOS_COMPUTER_USE_E2E_SESSION_TAP === "1"
        ? ["export MACOS_COMPUTER_USE_E2E_SESSION_TAP=1"]
        : []),
      ...artifactPolicyEnvironment(),
      `export MCU_VM_E2E_ARTIFACTS=${logs}`,
      `export MACOS_COMPUTER_USE_LIFECYCLE_PREFRESH_REPORT="${shared}/out/${stamp}/lifecycle-pre-fresh.json"`,
      ...(process.env.MACOS_COMPUTER_USE_E2E_FILTER
        ? [
            `export MACOS_COMPUTER_USE_E2E_FILTER='${process.env.MACOS_COMPUTER_USE_E2E_FILTER.replaceAll("'", "'\\''")}'`,
          ]
        : []),
      `approve=$(./dist/mcu-dev guest-helper approve ${logs}/approve.swift ${logs}/helper-cache.jsonl) || { touch ${logs}/DONE; exit 1; }; "$approve" watch > ${logs}/approvals.log 2>&1 &`,
      `display=$(./dist/mcu-dev guest-helper display ${logs}/display.swift ${logs}/helper-cache.jsonl) && "$display" ${displayWidth} ${displayHeight} > ${logs}/display.log 2>&1 || { touch ${logs}/DONE; exit 1; }`,
      ...names.map((name) =>
        marksAwareSuiteLine(name, allSuites[name], logs, rustForegroundSuites),
      ),
      ...(rustForegroundSuites
        ? [
            `if rm -rf -- "$mcu_fg_dir" && [[ ! -e "$mcu_fg_dir" ]]; then print -r -- 0 > ${logs}/foreground-policy-cleanup.exit; else print -r -- 1 > ${logs}/foreground-policy-cleanup.exit; fi`,
          ]
        : []),
      `bun scripts/vm-artifacts.ts export "$HOME/macos-computer-use/artifacts" ${logs} > ${logs}/artifact-export.log 2>&1; echo $? > ${logs}/artifact-export.exit`,
      "pkill -f 'vm-helpers/approve/helper watch'",
    ],
    4 * 3600_000,
  );
  const rows = (
    await Bun.file(resolve(dir, "exits.txt"))
      .text()
      .catch(() => "")
  )
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, exit, seconds] = line.split(" ");
      const valid = /^\S+ \d+ \d+$/.test(line);
      return {
        name,
        suite: allSuites[name],
        valid,
        exit: Number(exit),
        seconds: Number(seconds),
      };
    });
  const results = await Promise.all(
    rows.map(async (row) => {
      // Exit 0 alone is insufficient: older suites reported a blocked outcome and still exited 0.
      const log = await Bun.file(resolve(dir, `${row.name}.log`))
        .text()
        .catch(() => "");
      const tail = log.slice(-65536);
      const lastObject = tail.lastIndexOf("\n{");
      const candidates = [
        lastObject >= 0 ? tail.slice(lastObject + 1).trim() : tail.trim(),
        ...tail.split("\n").reverse(),
      ];
      let reportedOutcome: string | undefined;
      for (const candidate of candidates) {
        try {
          const summary = JSON.parse(candidate);
          const value =
            summary?.outcome ??
            summary?.status ??
            (typeof summary?.passed === "boolean"
              ? summary.passed
                ? "passed"
                : "failed"
              : undefined);
          if (["passed", "failed", "blocked", "skipped"].includes(value)) {
            reportedOutcome = value;
            break;
          }
        } catch {
          /* Build/tool output is not a suite summary. */
        }
      }
      return {
        ...row,
        reportedOutcome,
        surface: suiteSurface(row.name, productRuntime()),
        runtime:
          suiteSurface(row.name, productRuntime()) === "legacy-baseline"
            ? "legacy-baseline"
            : "rust",
      };
    }),
  );
  const exportStatus = (
    await Bun.file(resolve(dir, "artifact-export.exit"))
      .text()
      .catch(() => "missing")
  ).trim();
  const artifactExportExit = /^\d+$/.test(exportStatus)
    ? Number(exportStatus)
    : Number.NaN;
  let artifactVerificationError: string | undefined;
  if (artifactExportExit === 0) {
    try {
      await timed("host-artifact-verification", () =>
        verifyArtifactSnapshot(dir),
      );
      const acknowledgement = timedSync("artifact-acknowledgement", () =>
        guest(
          `cd ${guestRepo} && MACOS_COMPUTER_USE_E2E_VM=1 "$HOME/vm-tools/bun/bun" scripts/vm-artifacts.ts acknowledge "$HOME/macos-computer-use/artifacts" "${shared}/out/${stamp}/artifacts.json"`,
          { timeoutMs: 120_000 },
        ),
      );
      await writeFile(
        resolve(dir, "artifact-acknowledge.log"),
        acknowledgement,
      );
    } catch (error) {
      artifactVerificationError = String(error);
      await writeFile(
        resolve(dir, "artifact-verification-error.json"),
        JSON.stringify({ error: artifactVerificationError }, null, 2),
      );
    }
  }
  const foregroundPolicyCleanup = rustForegroundSuites
    ? (
        await Bun.file(resolve(dir, "foreground-policy-cleanup.exit"))
          .text()
          .catch(() => "missing")
      ).trim()
    : "0";
  const complete =
    foregroundPolicyCleanup === "0" &&
    artifactExportExit === 0 &&
    !artifactVerificationError &&
    results.length === names.length &&
    results.every(
      (row, index) =>
        row.valid &&
        row.name === names[index] &&
        Number.isInteger(row.exit) &&
        row.exit >= 0 &&
        Number.isFinite(row.seconds) &&
        row.seconds >= 0,
    );
  const passed =
    complete &&
    results.every(
      (row) =>
        row.exit === 0 &&
        (row.reportedOutcome === undefined || row.reportedOutcome === "passed"),
    );
  const blocked = results.some((row) => row.reportedOutcome === "blocked");
  const failed =
    !complete ||
    results.some(
      (row) =>
        row.reportedOutcome !== "blocked" &&
        (row.exit !== 0 ||
          row.reportedOutcome === "failed" ||
          row.reportedOutcome === "skipped"),
    );
  const outcome = passed ? "passed" : !failed && blocked ? "blocked" : "failed";
  const fullOrdinaryMatrix = ordinarySuites().every((name) =>
    names.includes(name),
  );
  const rustAcceptance =
    passed &&
    results.some((row) => row.surface === "production") &&
    results.every((row) => row.runtime !== "legacy-baseline");
  await writeFile(
    resolve(dir, "summary.json"),
    JSON.stringify(
      {
        vm,
        outcome,
        runtime: productRuntime(),
        rustAcceptance,
        releaseAcceptance: rustAcceptance && fullOrdinaryMatrix,
        fullOrdinaryMatrix,
        scope: acceptedReleaseScope,
        complete,
        foregroundPolicyCleanup: rustForegroundSuites
          ? foregroundPolicyCleanup
          : "not_applicable",
        artifactExportExit: Number.isFinite(artifactExportExit)
          ? artifactExportExit
          : null,
        phases: vmPhases,
        artifactHostVerified:
          artifactExportExit === 0 && !artifactVerificationError,
        artifactVerificationError,
        expectedSuites: names,
        results,
      },
      null,
      2,
    ),
  );
  for (const row of results)
    console.log(`${row.name}: exit ${row.exit} (${row.seconds}s)`);
  console.log(resolve(dir, "summary.json"));
  if (!passed) process.exitCode = outcome === "blocked" ? 2 : 1;
}

/** Triggers Terminal's capture alert and approves it, then reports what was pressed. */
async function approveConsent(driver = "./dist/mcu-dev") {
  const stamp = `approve-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const logs = `"${shared}/out/${stamp}"`;
  const dir = await terminal(
    stamp,
    [
      `{ cd ${guestRepo} && approve=$('${driver}' guest-helper approve ${logs}/approve.swift ${logs}/helper-cache.jsonl) && "$approve" provoke; } > ${logs}/approvals.log 2>&1`,
      `print -r -- "$?" > ${logs}/capture-readiness.exit`,
    ],
    300_000,
  );
  return captureReadinessResult(dir);
}

/**
 * Grants Accessibility, Screen Recording and PostEvent to the staged worker and Terminal by
 * writing the guest's system TCC database (the Cirrus images run with SIP disabled and
 * passwordless sudo). Each row carries the app's own designated requirement, as System Settings
 * would record it, so macOS honours it only for that signed app. Disposable guests only.
 */
function trust() {
  const worker =
    '"$HOME/Library/Application Support/macos-computer-use/test-worker/macOS Computer Use Worker.app"';
  const clients: [string, string][] = [
    ["dev.novnski.macos-computer-use.worker", worker],
    ["com.apple.Terminal", "/System/Applications/Utilities/Terminal.app"],
  ];
  const services = [
    "kTCCServiceAccessibility",
    "kTCCServiceScreenCapture",
    "kTCCServicePostEvent",
  ];
  const db = '"/Library/Application Support/com.apple.TCC/TCC.db"';
  return guest(
    [
      "set -e",
      ...clients.flatMap(([client, app]) => [
        `req=$(codesign -d -r- ${app} 2>&1 | sed -n 's/^designated => //p')`,
        'echo "$req" | csreq -r- -b /tmp/tcc.csreq',
        "hex=$(xxd -p /tmp/tcc.csreq | tr -d '\\n')",
        ...services.map(
          (service) =>
            `sudo -n sqlite3 ${db} "INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, flags) VALUES ('${service}', '${client}', 0, 2, 3, 1, X'$hex', 0);"`,
        ),
      ]),
      "sudo -n killall tccd || true; killall tccd || true; sleep 2",
      `sudo -n sqlite3 ${db} "SELECT service, client, auth_value FROM access WHERE client IN ('dev.novnski.macos-computer-use.worker', 'com.apple.Terminal') ORDER BY client, service;"`,
    ].join("\n"),
  );
}

/** Reads Terminal's own grants from inside Terminal (what the suites' helpers inherit). */
async function terminalGrants() {
  const stamp = `check-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const check =
    'import ApplicationServices; import CoreGraphics; print("terminal accessibility=\\(AXIsProcessTrusted()) screenRecording=\\(CGPreflightScreenCaptureAccess())")';
  await mkdir(resolve(out, stamp), { recursive: true });
  await writeFile(resolve(out, stamp, "grants.swift"), check);
  const dir = await terminal(
    stamp,
    [
      `cd ${guestRepo}`,
      `helper=$(./dist/mcu-dev guest-helper grants "${shared}/out/${stamp}/grants.swift" "${shared}/out/${stamp}/helper-cache.jsonl") && "$helper" > "${shared}/out/${stamp}/grants.txt" 2>&1`,
    ],
    300_000,
  );
  return (await Bun.file(resolve(dir, "grants.txt")).text()).trim();
}

async function prepare() {
  if (!existsSync(resolve(root, "build/macOS Computer Use Worker.app")))
    throw new Error("Run bun run build on the host first");
  await checkArtifactCapacity(out); // Capacity failure must happen before boot or guest mutation.
  await timed("boot", () => start(false));
  await timed("sync", sync);
  const stagedApp = guest(
    `${tools}; cd ${guestRepo} && MACOS_COMPUTER_USE_E2E_VM=1 bun -e 'import { stageTestWorker } from "./e2e/test-worker.ts"; process.stdout.write(await stageTestWorker(process.cwd()));'`,
  );
  const sip = guest("csrutil status", { timeoutMs: 10000 });
  if (/disabled/.test(sip)) console.log(timedSync("guest-grants", trust));
  const worker = timedSync("worker-readiness", () => status(stagedApp));
  console.log(worker);
  if (!worker.includes("worker accessibility=true screenRecording=true"))
    throw new Error(
      "Worker grants missing. Use the stopped-disk permission procedure in docs/features/reusable-vm.md; never change host TCC or clone the VM.",
    );
  const terminal = await timed("terminal-readiness", terminalGrants);
  console.log(terminal);
  if (!terminal.includes("terminal accessibility=true screenRecording=true"))
    throw new Error(
      "Terminal grants missing; use the stopped-disk permission procedure.",
    );
  console.log(await timed("capture-readiness", approveConsent));
}

if (command === "stop") tart(["stop", vm], { allowFailure: true });
else if (command === "prepare") {
  await prepare();
} else if (command === "approve") {
  const driver = await standaloneHelperDriver();
  console.log(await timed("capture-readiness", () => approveConsent(driver)));
} else if (command === "run" || command === "session") {
  // Validate selections before boot or any guest mutation.
  for (const name of rest)
    if (!Object.hasOwn(allSuites, name))
      throw new Error(`Unknown suite ${name}`);
  const nativeSession = nativeDistributionSession;
  if (nativeSession) {
    await checkArtifactCapacity(out);
    await timed("boot", () => start(false));
    await timed("native-distribution", async () => {
      const runner = Bun.spawn(
        [
          resolve(root, "dist/mcu-dev"),
          "guest-distribution",
          "--session",
          nativeSession,
        ],
        {
          cwd: root,
          stdout: "inherit",
          stderr: "inherit",
          timeout: 20 * 60_000,
        },
      );
      if ((await runner.exited) !== 0)
        throw new Error("Native distribution verification failed");
    });
  } else {
    await prepare();
    await run(rest);
  }
} else {
  console.error(`Unknown command ${command}`);
  process.exit(2);
}
