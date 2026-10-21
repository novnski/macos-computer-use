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

export const root = resolve(import.meta.dir, "..");
export const [command, vm, ...rest] = process.argv.slice(2);
if (!command || !vm) {
  console.error(
    "usage: bun scripts/vm-e2e.ts prepare|grant|approve|run|stop <vm> [suite...]",
  );
  process.exit(2);
}
export const shared = "/Volumes/My Shared Files";
export const guestRepo = "~/macos-computer-use";
// One fixed exchange folder per VM, not per checkout: a running VM keeps the shares it started
// with, so any checkout (the fixer's, the gate's) can run suites in the same long-lived VM.
export const out = resolve(homedir(), "Library/Caches/mcu-vm", vm, "out");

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

export function tart(
  args: string[],
  options: { allowFailure?: boolean; timeoutMs?: number } = {},
) {
  try {
    return execFileSync("tart", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs,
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

/** Copies this checkout and the shared tools into the guest. */
export function sync() {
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

export function status() {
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
