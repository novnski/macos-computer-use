// Runs E2E suites inside a Tart macOS VM, so steps that take the foreground (activation, full
// screen, leases, status menus, the Agent Desk display) never touch the host's desktop.
//
//   bun scripts/vm-e2e.ts prepare <vm>          start headless, sync this checkout, check the guest
//   bun scripts/vm-e2e.ts session <vm> [suite...]  refresh and run; prefer bun run vm for auto-stop
//   bun scripts/vm-e2e.ts approve <vm>          approve Terminal's monthly screen-capture alert
//   bun scripts/vm-e2e.ts run <vm> [suite...]   run suites with MACOS_COMPUTER_USE_E2E_FOREGROUND=1
//   bun scripts/vm-e2e.ts stop <vm>
//
// Source, dependencies and the signed app sync incrementally over the Guest Agent. Bun, Node
// and Chrome for Testing are shared read-only and copied in; no guest downloads are needed.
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
  rmSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { nativeWorkerBundle } from "./product-entrypoints.js";
import { performanceStage } from "./release-performance-staging.js";
import { guestTools, ordinarySuites } from "./vm-e2e-suites.js";
import {
  acquireVmLease,
  assertOnlyTargetRunning,
  managedVm,
} from "./vm-policy.js";
import { timedSync } from "./vm-timing.js";
import { guestInputs } from "./workflow-plan.js";

export const root = resolve(import.meta.dir, "..");
export const [command, vm, ...rest] = process.argv.slice(2);
if (!command || !vm) {
  console.error(
    "usage: bun scripts/vm-e2e.ts prepare|session|approve|run|stop <vm> [suite...]",
  );
  process.exit(2);
}
managedVm(vm);
if (!["prepare", "run", "session", "approve", "stop"].includes(command))
  throw new Error(
    "Use prepare, run, session, approve or stop; interactive guest grants are retired",
  );
acquireVmLease(`vm-e2e ${command} ${vm}`);
export const shared = "/Volumes/My Shared Files";
export const guestRepo = "~/macos-computer-use";
// One fixed exchange folder per VM, not per checkout: a running VM keeps the shares it started
// with, so any checkout (the fixer's, the gate's) can run suites in the same long-lived VM.
export const out = resolve(homedir(), "Library/Caches/mcu-vm", vm, "out");

const selectedSuites = rest.length
  ? rest
  : ["run", "session"].includes(command)
    ? ordinarySuites()
    : [];
const needsChrome = selectedSuites.some((name) =>
  guestTools.chrome.includes(name),
);
export const nativeDistributionSession =
  command === "session" &&
  selectedSuites.length === 1 &&
  selectedSuites[0] === "native-distribution"
    ? process.env.MCU_NATIVE_DISTRIBUTION_SESSION
    : undefined;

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
  if (nativeDistributionSession) return [];
  const bun = dirname(
    realpathSync(execFileSync("which", ["bun"], { encoding: "utf8" }).trim()),
  );
  const node = selfContainedNodeRoot();
  const chromeShare = needsChrome
    ? [
        `--dir=pw:${resolve(homedir(), "Library/Caches/ms-playwright", chromiumName())}:ro`,
      ]
    : [];
  const rustShares: string[] = [];
  // This tooling suite compiles a tiny fixture in the guest. Share the public compiler
  // read-only instead of installing another toolchain or copying Cargo's credentials/cache.
  if (rest.includes("rust-build-cache")) {
    const sysroot = execFileSync("rustc", ["--print", "sysroot"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const tools = resolve(out, "rust-tools");
    mkdirSync(tools, { recursive: true });
    copyFileSync(resolve(homedir(), ".local/bin/mbx"), resolve(tools, "mbx"));
    rustShares.push(`--dir=rust:${sysroot}:ro`, `--dir=mbx:${tools}:ro`);
  }
  return [
    `--dir=bun:${bun}:ro`,
    `--dir=node:${node}:ro`,
    ...chromeShare,
    `--dir=out:${out}`,
    ...rustShares,
  ];
}

/** The VM's configured display mode, which the guest is pinned to before the suites. */
export function configuredDisplay(): [number, number] {
  const row = JSON.parse(tart(["get", vm, "--format", "json"])) as {
    Display?: string;
  };
  const match = row.Display?.match(/^(\d+)x(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : [1920, 1080];
}

export function tart(
  args: string[],
  options: { allowFailure?: boolean; timeoutMs?: number } = {},
) {
  try {
    return execFileSync("tart", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs ?? 120_000,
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
export function guest(
  script: string,
  options: { allowFailure?: boolean; timeoutMs?: number } = {},
) {
  return tart(["exec", vm, "/bin/zsh", "-lc", script], options);
}
export async function start(graphics: boolean) {
  assertOnlyTargetRunning(vm);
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
  tart(["stop", vm, "--timeout", "30"], {
    allowFailure: true,
    timeoutMs: 60_000,
  });
  throw new Error(`${vm} did not answer through the Tart Guest Agent`);
}
function guestReady() {
  return (
    guest("echo ready", { allowFailure: true, timeoutMs: 5000 }).trim() ===
    "ready"
  );
}
export const tools = `export PATH="$HOME/vm-tools/bun:$HOME/vm-tools/node/bin:$PATH"`;

function stageElectronArchive() {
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
        return name;
      }
    }
  } catch {
    /* The suite reports a missing Electron binary as unverified. */
  }
}

export let stagedPerformanceEnvironment: Record<string, string> = {};
export async function captureReadinessResult(dir: string) {
  const log = (await Bun.file(resolve(dir, "approvals.log")).text()).trim();
  if (
    (await Bun.file(resolve(dir, "capture-readiness.exit")).text()).trim() !==
    "0"
  )
    throw new Error(`Guest capture readiness failed: ${log.slice(-2000)}`);
  return log;
}

export async function standaloneHelperDriver() {
  execFileSync(resolve(root, "scripts/mcu-dev"), ["--help"], {
    stdio: "ignore",
  });
  await start(false);
  return execFileSync(
    resolve(root, "target/debug/mcu-dev"),
    ["stage-guest-helper", "--source-checkout", root],
    { encoding: "utf8" },
  ).trim();
}

/** Copies this checkout and the shared tools into the guest. */
export async function sync() {
  const started = Date.now();
  mkdirSync(out, { recursive: true });
  // An interrupted sync can leave one transfer behind. The workflow lease excludes live peers.
  for (const name of readdirSync(out))
    if (/^sync-\d+\.tar$/.test(name)) rmSync(resolve(out, name));
  const suites = selectedSuites;
  const fullPreparation = command === "prepare";
  const electronArchive = suites.some((name) =>
    guestTools.electron.includes(name),
  )
    ? stageElectronArchive()
    : undefined;
  timedSync("tool-sync", () =>
    guest(
      [
        'test ! -L "$HOME/macos-computer-use"',
        `mkdir -p ~/vm-tools ${guestRepo}`,
        `rsync -a --delete "${shared}/bun/" ~/vm-tools/bun/`,
        `rsync -a --delete "${shared}/node/" ~/vm-tools/node/`,
        ...(needsChrome
          ? [
              "mkdir -p ~/Library/Caches/ms-playwright",
              "rm -rf ~/Library/Caches/ms-playwright/pw ~/Library/Caches/ms-playwright/chromium-shared",
              `rsync -a "${shared}/pw/" ~/Library/Caches/ms-playwright/${chromiumName()}/`,
            ]
          : []),
        ...(electronArchive
          ? [
              "mkdir -p ~/Library/Caches/electron/mcu-vm",
              `cp "${shared}/out/electron-cache/${electronArchive}" ~/Library/Caches/electron/mcu-vm/`,
            ]
          : []),
      ].join(" && "),
    ),
  );
  // Binary rsync over the public Guest Agent avoids virtiofs's stale-file cache and full
  // checkout tarballs. Only changed files cross the socket, including node_modules updates.
  const home = guest('printf "%s" "$HOME"', { timeoutMs: 10000 }).trim();
  if (!/^\/Users\/[A-Za-z0-9._-]+$/.test(home))
    throw new Error("Unexpected guest home");
  const destination = `${home}/macos-computer-use`;
  const shell =
    "/bin/sh '" +
    resolve(root, "scripts/tart-rsync.sh").replaceAll("'", "'\\''") +
    "'";
  const copy = (sources: string[], target: string, extra: string[] = []) =>
    execFileSync(
      "/usr/bin/rsync",
      [
        "-a",
        "--checksum",
        "--delete",
        "--rsync-path=/usr/bin/rsync",
        "-e",
        shell,
        ...extra,
        ...sources,
        `${vm}:${target}`,
      ],
      { encoding: "utf8", timeout: 180000 },
    );
  timedSync("source-sync", () =>
    copy(
      [`${root}/`],
      `${destination}/`,
      [
        "/artifacts",
        "/research",
        "/.claude",
        "/.codex",
        ".git",
        "/.worktrees",
        "/.env*",
        "/target",
        "/build",
        "/node_modules/.cache",
        "/eval/vendor",
        "/eval/.venv-*",
      ]
        .map((pattern) => `--exclude=${pattern}`)
        .concat(
          guestInputs.map((name) => `--include=/${name}/***`),
          guestInputs.map((name) => `--include=/${name}`),
          ["--exclude=/*"],
        ),
    ),
  );
  guest(
    'rm -rf "$HOME/macos-computer-use/.git" && mkdir -p "$HOME/macos-computer-use/build"',
  );
  // No trailing slash on the local .app: its spaced basename travels in rsync's binary
  // protocol, while the remote shell's destination remains a simple fixed directory.
  const buildInputs = [resolve(root, nativeWorkerBundle)];
  if (fullPreparation || suites.includes("rust-telemetry"))
    buildInputs.push(resolve(root, "build/rust-telemetry-probe"));
  timedSync("product-sync", () => copy(buildInputs, `${destination}/build/`));
  if (
    rest.some(
      (name) => name.startsWith("legacy-baseline-") || name === "bench",
    ) &&
    !process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT
  ) {
    const baseline = resolve(
      root,
      "build/legacy/macOS Computer Use Worker.app",
    );
    if (!existsSync(baseline))
      throw new Error(`Explicit legacy baseline requires ${baseline}`);
    guest('mkdir -p "$HOME/macos-computer-use/build/legacy"');
    timedSync("legacy-baseline-sync", () =>
      copy([baseline], `${destination}/build/legacy/`),
    );
  }
  if (
    rest.some(
      (name) =>
        name === "rust-capture-perf" || name === "rust-capture-perf-contract",
    )
  ) {
    const plan = JSON.parse(
      readFileSync(resolve(root, "build/rust-capture-perf/plan.json"), "utf8"),
    );
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(plan.runId))
      throw new Error("Invalid paired capture staging run ID");
    guest(
      'rm -rf "$HOME/macos-computer-use/build/rust-capture-perf" && mkdir -p "$HOME/macos-computer-use/build/rust-capture-perf"',
    );
    copy(
      [
        resolve(root, "build/rust-capture-perf/plan.json"),
        resolve(root, "build/rust-capture-perf", plan.runId),
      ],
      `${destination}/build/rust-capture-perf/`,
    );
  }
  if (
    rest.includes("rust-release-performance") ||
    process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT
  ) {
    const staged = await performanceStage(
      root,
      destination,
      rest.includes("rust-release-performance"),
    );
    try {
      for (const item of staged.copies) {
        guest(`mkdir -p '${item.to.replaceAll("'", "'\\''")}'`);
        copy([item.from], item.to);
      }
      stagedPerformanceEnvironment = staged.environment;
    } finally {
      await staged.cleanup();
    }
  }
  console.log(
    JSON.stringify({
      phase: "sync",
      vm,
      transport: "tart-agent-rsync",
      wallMs: Date.now() - started,
    }),
  );
}

export function status(stagedApp: string) {
  return guest(
    [
      tools,
      "echo session=$(launchctl managername)",
      "echo sip=$(csrutil status | sed 's/.*: //')",
      "echo os=$(sw_vers -productVersion)",
      "echo clt=$(xcrun --find swiftc >/dev/null 2>&1 && echo yes || echo no)",
      "echo bun=$(bun --version) node=$(node --version)",
      `cd ${guestRepo} && MACOS_COMPUTER_USE_APP_PATH='${stagedApp.replaceAll("'", "'\\''")}' MACOS_COMPUTER_USE_E2E_VM=1 bun -e 'import { stageTestWorker } from "./e2e/test-worker.ts"; process.env.MACOS_COMPUTER_USE_SOCKET_PATH = process.env.HOME + "/Library/Caches/macos-computer-use/s-vm.sock"; process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon"; await stageTestWorker(process.cwd()); const { NativeWorker } = await import("./src/native.ts"); const w = new NativeWorker(); const p = await w.request("permissions"); console.log("worker accessibility=" + p.accessibility + " screenRecording=" + p.screenRecording + " policy=" + JSON.stringify(p.foregroundPolicy?.mode ?? p.foregroundPolicy)); await w.request("shutdown_if_idle").catch(() => {}); w.close();'`,
    ].join("; "),
    { allowFailure: true },
  );
}

/** Suites that take the foreground run only here; every suite runs once, in order. */
