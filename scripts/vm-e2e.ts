import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  artifactPolicyEnvironment,
  checkArtifactCapacity,
  checkRunMetadata,
  markArtifactRun,
  verifyArtifactSnapshot,
} from "./vm-artifacts.js";
import { fresh } from "./vm-e2e-fresh.js";
import {
  command,
  guest,
  guestRepo,
  out,
  rest,
  root,
  shared,
  start,
  status,
  sync,
  tart,
  tools,
  vm,
} from "./vm-e2e-host.js";
import { allSuites, explicitSuites } from "./vm-e2e-suites.js";

/**
 * macOS 15+ asks once a month before an app may "bypass the system private window picker",
 * separately from the Screen Recording grant. In this disposable guest only, a helper started
 * from Terminal (which holds Accessibility) presses Allow on that one alert: `provoke` triggers
 * Terminal's own alert and approves it; `watch` approves any that appear while suites run.
 */
const approveCapture = String.raw`import AppKit
import ApplicationServices
import ScreenCaptureKit

func value(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var result: AnyObject?
  return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}
func walk(_ element: AXUIElement, _ depth: Int, _ texts: inout [String], _ buttons: inout [(String, AXUIElement)]) {
  guard depth < 12 else { return }
  let role = value(element, kAXRoleAttribute) as? String ?? ""
  let title = value(element, kAXTitleAttribute) as? String ?? ""
  if role == kAXButtonRole { buttons.append((title, element)) }
  for name in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
    if let text = value(element, name) as? String { texts.append(text) }
  }
  for child in value(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
    walk(child, depth + 1, &texts, &buttons)
  }
}
let mode = CommandLine.arguments.dropFirst().first ?? "watch"
if mode == "provoke" {
  // ScreenCaptureKit is what raises the alert; screencapture(1) does not.
  Task.detached {
    do {
      let content = try await SCShareableContent.current
      guard let display = content.displays.first else { return print("no display") }
      let filter = SCContentFilter(display: display, excludingWindows: [])
      let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: SCStreamConfiguration())
      print("captured \(image.width)x\(image.height)")
      fflush(stdout)
      exit(0) // Already granted: don't spend the entire 45-second alert budget on every run.
    } catch { print("capture failed: \(error)") }
    fflush(stdout)
  }
}
let deadline = Date().addingTimeInterval(mode == "provoke" ? 45 : 4 * 3600)
var approved = 0
var lastApproval = Date.distantPast
while Date() < deadline {
  if mode == "provoke", approved > 0, Date().timeIntervalSince(lastApproval) > 5 { break }
  for app in NSWorkspace.shared.runningApplications where app.bundleIdentifier == "com.apple.UserNotificationCenter" {
    let process = AXUIElementCreateApplication(app.processIdentifier)
    for window in value(process, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
      var texts: [String] = []
      var buttons: [(String, AXUIElement)] = []
      walk(window, 0, &texts, &buttons)
      guard let prompt = texts.first(where: { $0.contains("bypass the system private window picker") }),
        let allow = buttons.first(where: { $0.0 == "Allow" })?.1
      else { continue }
      let result = AXUIElementPerformAction(allow, kAXPressAction as CFString)
      print("\(ISO8601DateFormatter().string(from: Date())) pressed Allow (\(result.rawValue)): \(prompt)")
      fflush(stdout)
      approved += 1
      lastApproval = Date()
    }
  }
  usleep(500_000)
}
print("approved=\(approved)")
`;

/**
 * A headless guest boots at 1024x768 and jumps to the VM's configured display mode as soon as
 * another display appears (the Agent Desk's virtual display), which moves every window. Pinning
 * the configured mode first keeps the guest's display stable during the suites.
 */
const pinDisplay = String.raw`import CoreGraphics
import Foundation

let display = CGMainDisplayID()
let width = Int(CommandLine.arguments[1]) ?? 1920, height = Int(CommandLine.arguments[2]) ?? 1080
let options = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
let modes = (CGDisplayCopyAllDisplayModes(display, options) as? [CGDisplayMode]) ?? []
func describe(_ mode: CGDisplayMode?) -> String { mode.map { "\($0.width)x\($0.height)@\($0.pixelWidth)x\($0.pixelHeight)" } ?? "none" }
print("before \(describe(CGDisplayCopyDisplayMode(display)))")
guard let mode = modes.filter({ $0.width == width && $0.height == height }).max(by: { $0.pixelWidth < $1.pixelWidth }) else {
  print("no \(width)x\(height) mode among \(modes.map(describe))"); exit(0)
}
var config: CGDisplayConfigRef?
CGBeginDisplayConfiguration(&config)
CGConfigureDisplayWithDisplayMode(config, display, mode, nil)
print("configure \(CGCompleteDisplayConfiguration(config, .permanently).rawValue)")
print("after \(describe(CGDisplayCopyDisplayMode(display)))")
`;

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
extras=$(ps -axo pid=,command= | awk -v self=$$ '$1 != self && (index($0, "/macos-computer-use/build/") || index($0, "/macos-computer-use/artifacts/") || index($0, "/macos-computer-use/test-worker/") || index($0, "/macos-computer-use/dist/server.js") || index($0, "/macos-computer-use/dist/gateway.js")) { print $1 }')
targets="$all $extras"
for pid in \${(z)targets}; do
  kill -TERM "$pid" 2>/dev/null || true
done
sleep 1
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
    guest(`open -a Terminal "${shared}/out/${stamp}/run.command"`);
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(resolve(dir, "DONE"))) {
      try {
        await checkRunMetadata(dir);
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
      await Bun.sleep(5000);
    }
    if (interrupted) throw new Error(`${stamp} interrupted by ${interrupted}`);
  } finally {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  }
  return dir;
}

/** The VM's configured display mode, which the guest is pinned to before the suites. */
function configuredDisplay(): [number, number] {
  const row = JSON.parse(tart(["get", vm, "--format", "json"])) as {
    Display?: string;
  };
  const match = row.Display?.match(/^(\d+)x(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : [1920, 1080];
}

async function run(selected: string[]) {
  const [displayWidth, displayHeight] = configuredDisplay();
  const names = selected.length
    ? selected
    : Object.keys(allSuites).filter((name) => !explicitSuites.has(name));
  for (const name of names)
    if (!allSuites[name]) throw new Error(`Unknown suite ${name}`);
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
      // The VM is disposable test hardware: the foreground policy is opened up here only.
      "defaults write dev.novnski.macos-computer-use.worker ForegroundPolicy always",
      `cd ${guestRepo}`,
      "export MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
      "export MACOS_COMPUTER_USE_E2E_VM=1",
      ...artifactPolicyEnvironment(),
      `export MCU_VM_E2E_ARTIFACTS=${logs}`,
      `export MACOS_COMPUTER_USE_LIFECYCLE_PREFRESH_REPORT="${shared}/out/${stamp}/lifecycle-pre-fresh.json"`,
      ...(process.env.MACOS_COMPUTER_USE_E2E_FILTER
        ? [
            `export MACOS_COMPUTER_USE_E2E_FILTER='${process.env.MACOS_COMPUTER_USE_E2E_FILTER.replaceAll("'", "'\\''")}'`,
          ]
        : []),
      // The browser suites read the native-messaging manifest a local install writes.
      `bun run install:browser > ${logs}/install-browser.log 2>&1`,
      `xcrun swiftc -O ${logs}/approve.swift -o ${logs}/approve && { ${logs}/approve watch > ${logs}/approvals.log 2>&1 & }`,
      `xcrun swiftc -O ${logs}/display.swift -o ${logs}/display && ${logs}/display ${displayWidth} ${displayHeight} > ${logs}/display.log 2>&1`,
      ...names.map(
        (name) =>
          // Terminal stands in for the user's app: macOS 14 leaves no app in front once a
          // suite's fixture quits, and suites check that the user's app keeps the foreground.
          `open -a Terminal; sleep 1; start=$(date +%s); ${allSuites[name]} > ${logs}/${name}.log 2>&1; echo "${name} $? $(( $(date +%s) - start ))" >> ${logs}/exits.txt`,
      ),
      `bun scripts/vm-artifacts.ts export "$HOME/macos-computer-use/artifacts" ${logs} > ${logs}/artifact-export.log 2>&1; echo $? > ${logs}/artifact-export.exit`,
      "pkill -f 'approve watch'",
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
      return { ...row, reportedOutcome };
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
      await verifyArtifactSnapshot(dir);
      const acknowledgement = guest(
        `cd ${guestRepo} && MACOS_COMPUTER_USE_E2E_VM=1 "$HOME/vm-tools/bun/bun" scripts/vm-artifacts.ts acknowledge "$HOME/macos-computer-use/artifacts" "${shared}/out/${stamp}/artifacts.json"`,
        { timeoutMs: 120_000 },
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
  const complete =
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
  await writeFile(
    resolve(dir, "summary.json"),
    JSON.stringify(
      {
        vm,
        outcome: passed ? "passed" : "failed",
        complete,
        artifactExportExit: Number.isFinite(artifactExportExit)
          ? artifactExportExit
          : null,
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
  if (!passed) process.exitCode = 1;
}

/** Triggers Terminal's capture alert and approves it, then reports what was pressed. */
async function approveConsent() {
  const stamp = `approve-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const logs = `"${shared}/out/${stamp}"`;
  const dir = await terminal(
    stamp,
    [
      `xcrun swiftc -O ${logs}/approve.swift -o ${logs}/approve`,
      `${logs}/approve provoke > ${logs}/approvals.log 2>&1`,
    ],
    300_000,
  );
  return (await Bun.file(resolve(dir, "approvals.log")).text()).trim();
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
  const dir = await terminal(
    stamp,
    [`swift -e '${check}' > "${shared}/out/${stamp}/grants.txt" 2>&1`],
    300_000,
  );
  return (await Bun.file(resolve(dir, "grants.txt")).text()).trim();
}

async function prepare() {
  if (!existsSync(resolve(root, "build/macOS Computer Use Worker.app")))
    throw new Error("Run bun run build on the host first");
  await checkArtifactCapacity(out); // Capacity failure must happen before boot or guest mutation.
  await start(false);
  sync();
  guest(
    `${tools}; cd ${guestRepo} && bun -e 'import { stageTestWorker } from "./e2e/test-worker.ts"; await stageTestWorker(process.cwd());'`,
  );
  const sip = guest("csrutil status", { timeoutMs: 10000 });
  if (/disabled/.test(sip)) console.log(trust());
  const worker = status();
  console.log(worker);
  if (!worker.includes("worker accessibility=true screenRecording=true"))
    throw new Error(
      "Worker grants missing. Use the stopped-disk permission procedure in docs/features/reusable-vm.md; never change host TCC or clone the VM.",
    );
  const terminal = await terminalGrants();
  console.log(terminal);
  if (!terminal.includes("terminal accessibility=true screenRecording=true"))
    throw new Error(
      "Terminal grants missing; use the stopped-disk permission procedure.",
    );
  console.log(await approveConsent());
}

if (command === "stop") tart(["stop", vm], { allowFailure: true });
else if (command === "prepare") {
  await prepare();
} else if (command === "approve") {
  await start(false);
  console.log(await approveConsent());
} else if (command === "run" || command === "session") {
  // Validate selections before boot or any guest mutation.
  for (const name of rest)
    if (!allSuites[name]) throw new Error(`Unknown suite ${name}`);
  await prepare();
  await run(rest);
} else {
  console.error(`Unknown command ${command}`);
  process.exit(2);
}
