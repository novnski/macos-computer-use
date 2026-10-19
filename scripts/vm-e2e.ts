// Runs E2E suites inside a Tart macOS VM, so steps that take the foreground (activation, full
// screen, leases, status menus, the Agent Desk display) never touch the host's desktop.
//
//   bun scripts/vm-e2e.ts prepare <vm>          start headless, sync this checkout, check the guest
//   bun scripts/vm-e2e.ts grant <vm>            show the VM window for the one-time permission grant
//   bun scripts/vm-e2e.ts approve <vm>          approve Terminal's monthly screen-capture alert
//   bun scripts/vm-e2e.ts run <vm> [suite...]   run suites with MACOS_COMPUTER_USE_E2E_FOREGROUND=1
//   bun scripts/vm-e2e.ts stop <vm>
//
// Nothing is downloaded into the guest: this checkout (with its signed build and node_modules),
// the host's Bun and Node, and the host's Chrome for Testing are shared read-only and copied in.
// Build on the host first (`bun run build`); the worker keeps the host's signing identity, so its
// permission grants survive rebuilds. Test-only fixtures use explicit VM-only ad-hoc signing;
// developer private keys are never copied into a guest.
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const [command, vm, ...rest] = process.argv.slice(2);
if (!command || !vm) {
  console.error(
    "usage: bun scripts/vm-e2e.ts prepare|grant|approve|run|stop <vm> [suite...]",
  );
  process.exit(2);
}
const shared = "/Volumes/My Shared Files";
const guestRepo = "~/macos-computer-use";
// One fixed exchange folder per VM, not per checkout: a running VM keeps the shares it started
// with, so any checkout (the fixer's, the gate's) can run suites in the same long-lived VM.
const out = resolve(homedir(), "Library/Caches/mcu-vm", vm, "out");

// check-chrome-launches: no launch. This file copies Chrome for Testing into the guest; the
// suites that launch it there pass the keychain flags themselves.
/** The newest Chrome for Testing in the host's Playwright cache, e.g. chromium-1200. */
function chromiumName(): string {
  const cache = resolve(homedir(), "Library/Caches/ms-playwright");
  const chromium = readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
  if (!chromium)
    throw new Error("No Chrome for Testing in the host's Playwright cache");
  return chromium;
}

/**
 * Official Node distributions are self-contained apart from macOS system libraries. Homebrew's
 * executable links a large set of `/opt/homebrew/opt/*` dylibs; sharing only its Cellar directory
 * makes that binary fail in a clean guest before an E2E suite starts. Pick a supported (22–25)
 * self-contained Node from PATH and fail explicitly when the host has none.
 */
function selfContainedNodeRoot(): string {
  const candidates = [
    ...new Set<string>(
      execFileSync("/usr/bin/which", ["-a", "node"], { encoding: "utf8" })
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((path) => realpathSync(path, "utf8")),
    ),
  ];
  for (const executable of candidates) {
    const version = execFileSync(executable, ["--version"], {
      encoding: "utf8",
    }).trim();
    const major = Number(version.match(/^v(\d+)\./)?.[1]);
    if (!Number.isInteger(major) || major < 22 || major >= 26) continue;
    const dependencies = execFileSync("otool", ["-L", executable], {
      encoding: "utf8",
    })
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(" ")[0])
      .filter(Boolean);
    if (
      dependencies.every(
        (dependency) =>
          dependency.startsWith("/System/Library/") ||
          dependency.startsWith("/usr/lib/"),
      )
    )
      return resolve(executable, "../..");
  }
  throw new Error(
    "VM E2E needs a self-contained Node 22–25 on PATH; Homebrew's dynamically linked node cannot be shared alone",
  );
}

/** Self-contained host tools shared into the guest. */
function hostShares(): string[] {
  const bun = dirname(
    realpathSync(execFileSync("which", ["bun"], { encoding: "utf8" }).trim()),
  );
  const node = selfContainedNodeRoot();
  const cache = resolve(homedir(), "Library/Caches/ms-playwright");
  const chromium = chromiumName();
  return [
    `--dir=bun:${bun}:ro`,
    `--dir=node:${node}:ro`,
    `--dir=pw:${resolve(cache, chromium)}:ro`,
    `--dir=out:${out}`,
  ];
}

function tart(args: string[], options: { allowFailure?: boolean } = {}) {
  try {
    return execFileSync("tart", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (options.allowFailure) return "";
    throw error;
  }
}
function running() {
  const rows = JSON.parse(tart(["list", "--format", "json"]) || "[]") as {
    Name: string;
    State?: string;
    Running?: boolean;
  }[];
  return rows.some(
    (row) =>
      row.Name === vm && (row.State === "running" || row.Running === true),
  );
}
/** Runs a login shell command in the guest's user session through the Tart Guest Agent. */
function guest(script: string, options: { allowFailure?: boolean } = {}) {
  return tart(["exec", vm, "/bin/zsh", "-lc", script], options);
}
async function start(graphics: boolean) {
  if (running()) return;
  await mkdir(out, { recursive: true });
  // No clipboard sharing: the guest agent would copy the suites' clipboard writes to the host
  // (and the host's into the guest, which replaced a paste's clipboard mid-paste).
  const args = ["run", vm, "--no-clipboard", ...hostShares()];
  if (!graphics) args.push("--no-graphics");
  const child = spawn("tart", args, { detached: true, stdio: "ignore" });
  child.unref();
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (guestReady()) return;
    await Bun.sleep(2000);
  }
  throw new Error(`${vm} did not answer through the Tart Guest Agent`);
}
function guestReady() {
  return guest("echo ready", { allowFailure: true }).trim() === "ready";
}
const tools = `export PATH="$HOME/vm-tools/bun:$HOME/vm-tools/node/bin:$PATH"`;

/** Copies this checkout and the shared tools into the guest. */
function sync() {
  mkdirSync(out, { recursive: true });
  // The marks suite also exercises Electron. Reuse only its matching host-cached macOS archive;
  // do not silently skip that feature or download/install anything inside the guest.
  let electronArchive: string | undefined;
  try {
    const version = JSON.parse(
      readFileSync(resolve(root, "node_modules/electron/package.json"), "utf8"),
    ).version as string;
    if (/^\d+\.\d+\.\d+(?:[.-][A-Za-z0-9.-]+)?$/.test(version)) {
      const name = `electron-v${version}-darwin-${process.arch === "arm64" ? "arm64" : "x64"}.zip`;
      const cache = resolve(homedir(), "Library/Caches/electron");
      const source = readdirSync(cache)
        .map((entry) => resolve(cache, entry, name))
        .find(existsSync);
      if (source) {
        mkdirSync(resolve(out, "electron-cache"), { recursive: true });
        copyFileSync(source, resolve(out, "electron-cache", name));
        electronArchive = name;
      }
    }
  } catch {
    /* The suite reports a missing Electron binary as unverified. */
  }
  guest(
    [
      `mkdir -p ~/vm-tools ~/Library/Caches/ms-playwright ${guestRepo}`,
      `rsync -a --delete "${shared}/bun/" ~/vm-tools/bun/`,
      `rsync -a --delete "${shared}/node/" ~/vm-tools/node/`,
      // The browser suites look for ms-playwright/chromium-<revision>, the host's own name.
      `rm -rf ~/Library/Caches/ms-playwright/pw ~/Library/Caches/ms-playwright/chromium-shared`,
      `rsync -a "${shared}/pw/" ~/Library/Caches/ms-playwright/${chromiumName()}/`,
      ...(electronArchive
        ? [
            "mkdir -p ~/Library/Caches/electron/mcu-vm",
            `cp "${shared}/out/electron-cache/${electronArchive}" ~/Library/Caches/electron/mcu-vm/`,
          ]
        : []),
    ].join(" && "),
  );
  // The guest's virtiofs view of a running VM's share serves stale data for minutes after the
  // host rewrites a file (a rebuilt worker arrived as the previous build). A tarball under a
  // new name cannot be stale, so the checkout travels that way.
  const tarball = `sync-${Date.now()}.tar`;
  execFileSync("tar", [
    "-cf",
    resolve(out, tarball),
    ...[
      "./artifacts",
      "./research",
      "./.claude",
      "./build/*.sock",
      "./build/*.sock.lock",
      "./build/gateway",
      // Rust products are built and copied into dist/ on the host. Cargo's target directory is
      // large, host-specific build state and must never be duplicated into the constrained guest.
      "./target",
    ].flatMap((pattern) => ["--exclude", pattern]),
    "-C",
    root,
    ".",
  ]);
  try {
    guest(
      [
        "rm -rf ~/vm-sync && mkdir ~/vm-sync",
        `tar -xf "${shared}/out/${tarball}" -C ~/vm-sync`,
        `rsync -a --delete --exclude artifacts --exclude research --exclude .claude --exclude target --exclude 'build/*.sock' --exclude 'build/*.sock.lock' --exclude 'build/gateway' ~/vm-sync/ ${guestRepo}/`,
        "rm -rf ~/vm-sync",
      ].join(" && "),
    );
  } finally {
    execFileSync("rm", ["-f", resolve(out, tarball)]);
  }
}

function status() {
  return guest(
    [
      tools,
      "echo session=$(launchctl managername)",
      "echo sip=$(csrutil status | sed 's/.*: //')",
      "echo os=$(sw_vers -productVersion)",
      "echo clt=$(xcrun --find swiftc >/dev/null 2>&1 && echo yes || echo no)",
      "echo bun=$(bun --version) node=$(node --version)",
      `cd ${guestRepo} && bun -e 'import { stageTestWorker } from "./e2e/test-worker.ts"; process.env.MACOS_COMPUTER_USE_SOCKET_PATH = process.env.HOME + "/Library/Caches/macos-computer-use/s-vm.sock"; process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon"; await stageTestWorker(process.cwd()); const { NativeWorker } = await import("./src/native.ts"); const w = new NativeWorker(); const p = await w.request("permissions"); console.log("worker accessibility=" + p.accessibility + " screenRecording=" + p.screenRecording + " policy=" + JSON.stringify(p.foregroundPolicy?.mode ?? p.foregroundPolicy)); await w.request("shutdown_if_idle").catch(() => {}); w.close();'`,
    ].join("; "),
    { allowFailure: true },
  );
}

/** Suites that take the foreground run only here; every suite runs once, in order. */
const allSuites: Record<string, string> = {
  // The call benchmark for the speed gate (ops/gate.sh runs it for main and the candidate in turn;
  // it is not part of the suite matrix). Writes artifacts/bench-vm/result.json.
  // The folder is cleared first: a previous run's fixture-state.json named a dead fixture pid.
  bench:
    "rm -rf artifacts/bench-vm && bun e2e/bench.ts --repeat 20 --label vm --out artifacts/bench-vm",
  native: "bun run e2e",
  "native-daemon": "bun run e2e:native",
  paste: "bun e2e/paste.ts",
  intervention: "bun e2e/intervention.ts",
  coherence: "bun e2e/coherence.ts",
  permissions: "bun e2e/permissions.ts",
  "system-ui": "bun e2e/system-ui.ts",
  ocr: "bun e2e/ocr.ts",
  "ax-actions": "bun e2e/ax-actions.ts",
  waits: "bun e2e/waits.ts",
  "worker-health": "bun e2e/worker-health.ts",
  blockers: "bun e2e/blockers.ts",
  topology: "bun e2e/topology.ts",
  "agent-desk": "bun e2e/agent-desk.ts",
  "agent-desk-crash": "bun e2e/agent-desk.ts crash",
  "agent-desk-guard": "bun e2e/agent-desk.ts guard",
  "lease-video": "bun e2e/lease-video.ts",
  "chromium-input": "bun e2e/chromium-input.ts",
  "setup-ui-preview": "bun e2e/setup-ui.ts preview",
  runtime: "bun run e2e:runtime",
  cancellation: "bun run e2e:cancellation --native",
  "browser-host": "bun run e2e:browser-host",
  gateway: "bun e2e/gateway.ts --native",
  "gateway-rust": "bun e2e/gateway.ts --native --rust",
  "rust-app": "bun e2e/rust-app.ts",
  "rust-foundation": "bun e2e/rust-foundation.ts",
  "rust-observe": "bun e2e/rust-observe.ts",
  "rust-press": "bun e2e/rust-press.ts",
  "rust-values": "bun e2e/rust-values.ts",
  "rust-actions": "bun e2e/rust-actions.ts",
  "rust-set-value": "bun e2e/rust-set-value.ts",
  "rust-select-text": "bun e2e/rust-select-text.ts",
  "rust-insert-text": "bun e2e/rust-insert-text.ts",
  "rust-read-budget": "bun e2e/rust-read-budget.ts",
  "rust-protected-target": "bun e2e/rust-protected-target.ts",
  "rust-blocklist": "bun e2e/rust-blocklist.ts",
  surfaces: "bun run e2e:surfaces",
  transfers: "bun run e2e:transfers",
  browser: "bun run e2e:browser",
  "target-stop": "bun run e2e:target-stop",
  batch: "bun run e2e:batch",
  perception: "bun run e2e:perception",
  "native-actions": "bun run e2e:native-actions",
  consent: "bun run e2e:consent",
  activity: "bun run e2e:activity",
  interface: "bun run e2e:interface",
  workflows: "bun run e2e:workflows",
  teach: "bun run e2e:teach",
  "capture-privacy": "bun run e2e:capture-privacy",
  protocol: "bun run e2e:protocol",
  "structured-actions": "bun run e2e:structured-actions",
  marks: "bun run e2e:marks",
  "browser-features": "bun run e2e:browser-features",
  cli: "bun run e2e:cli",
  installers: "bun run e2e:installers",
  doctor: "bun run e2e:doctor",
  lifecycle: "bun scripts/install.ts && bun run e2e:lifecycle",
};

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
  guest(`open -a Terminal "${shared}/out/${stamp}/run.command"`);
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(resolve(dir, "DONE"))) {
    if (Date.now() > deadline)
      throw new Error(`${stamp} did not finish in time`);
    await Bun.sleep(5000);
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
  const names = selected.length ? selected : Object.keys(allSuites);
  for (const name of names)
    if (!allSuites[name]) throw new Error(`Unknown suite ${name}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logs = `"${shared}/out/${stamp}"`;
  const dir = await terminal(
    stamp,
    [
      // The VM is disposable test hardware: the foreground policy is opened up here only.
      "defaults write dev.novnski.macos-computer-use.worker ForegroundPolicy always",
      `cd ${guestRepo}`,
      "export MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
      "export MACOS_COMPUTER_USE_E2E_VM=1",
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
      `rsync -a ${guestRepo}/artifacts/ ${logs}/artifacts/`,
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
  const complete =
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

/**
 * Makes macOS list macOS Computer Use Worker and Terminal under Accessibility and Screen Recording,
 * then opens the Accessibility pane, so the user only switches four toggles in the VM window.
 */
async function requestGrants() {
  const stamp = `grant-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const request =
    "import ApplicationServices; import CoreGraphics; _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary); _ = CGRequestScreenCaptureAccess()";
  await terminal(
    stamp,
    [
      `cd ${guestRepo}`,
      `bun -e 'import { stageTestWorker } from "./e2e/test-worker.ts"; await stageTestWorker(process.cwd());'`,
      `swift -e '${request}' || true`,
      `open "$HOME/Library/Application Support/macos-computer-use/test-worker/macOS Computer Use Worker.app"`,
      'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"',
    ],
    300_000,
  );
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

if (command === "stop") tart(["stop", vm], { allowFailure: true });
else if (command === "grant") {
  tart(["stop", vm], { allowFailure: true });
  await start(true);
  sync();
  await requestGrants();
  console.log(status());
} else if (command === "prepare") {
  await start(false);
  sync();
  console.log(status());
  console.log(trust());
  console.log(status());
  console.log(await terminalGrants());
  console.log(await approveConsent());
} else if (command === "approve") {
  await start(false);
  console.log(await approveConsent());
} else if (command === "run") {
  if (!existsSync(resolve(root, "build/macOS Computer Use Worker.app")))
    throw new Error("Run bun run build on the host first");
  await start(false);
  sync();
  await run(rest);
} else {
  console.error(`Unknown command ${command}`);
  process.exit(2);
}
