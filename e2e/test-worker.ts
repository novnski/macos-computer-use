import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  productAppPath,
  productRuntime,
  rustBuildManifest,
} from "../scripts/product-entrypoints.js";
import { socketPath } from "./socket-dir.js";

// Suites exercise every tool, so they get the full catalog unless a run names a profile
// (benchmarks and agent smoke runs pass core, the default, to measure what agents get).
process.env.MACOS_COMPUTER_USE_TOOL_PROFILE ??= "full";
// Fixture apps need no consent answers in E2E (docs/features/consent.md, "Test-only grants").
// Set on import, so suites that copy process.env before staging the worker still pass it on.
process.env.MACOS_COMPUTER_USE_E2E_TEST_GRANTS ??= "1";
// App rules are off by default. The consent suite turns them on in the test-only defaults domain
// for its own checks and clears them on exit, but an interrupted run skips that, and every later
// suite would then see rules on. Every suite starts from the default (consent expects it too).
// Test workers keep their activity timeline out of the user's history (docs/features/activity.md).
// Set on import, so suites that copy process.env before staging still pass it on.
process.env.MACOS_COMPUTER_USE_ACTIVITY_DIR ??= resolve(
  homedir(),
  "Library/Application Support/macos-computer-use/test-worker/activity",
);

/**
 * Short-lived workers launched from every checkout and worktree build kept raising the Screen
 * Recording "bypass the system private window picker" confirmation, and macOS (replayd logs
 * "user acknowledgement refused") drops the user's answer once the asking process has exited.
 * E2E suites run one at a time and copy this checkout's signed build to one stable per-user path,
 * so a single identity holds the answer for all of them. An explicit MACOS_COMPUTER_USE_APP_PATH still
 * wins, for example to test the installed app.
 */
export async function stageTestWorker(root: string): Promise<string> {
  if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
    throw new Error("Native E2E workers run only inside the verification VM");
  if (productRuntime() === "rust")
    process.env.MACOS_COMPUTER_USE_SOCKET_PATH ??= socketPath();
  try {
    execFileSync(
      "defaults",
      [
        "delete",
        "dev.novnski.macos-computer-use.worker.e2e",
        "ConsentEnforced",
      ],
      { stdio: "pipe" },
    );
  } catch {}

  endFixturesOnExit(resolve(root, "build"));
  if (process.env.MACOS_COMPUTER_USE_APP_PATH) {
    if (productRuntime() === "rust")
      rustBuildManifest(process.env.MACOS_COMPUTER_USE_APP_PATH);
    process.env.MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH ??=
      process.env.MACOS_COMPUTER_USE_APP_PATH;
    return process.env.MACOS_COMPUTER_USE_APP_PATH;
  }
  const source = productAppPath(root);
  if (!existsSync(source))
    throw new Error(`Run bun run build first. Missing ${source}`);
  if (productRuntime() === "rust") rustBuildManifest(source);
  const directory =
    process.env.MACOS_COMPUTER_USE_TEST_WORKER_DIR ??
    resolve(
      homedir(),
      productRuntime() === "rust"
        ? "Library/Application Support/macos-computer-use/test-worker"
        : "Library/Application Support/macos-computer-use/test-worker/legacy-baseline",
    );
  const destination = resolve(directory, "macOS Computer Use Worker.app");
  const incoming = resolve(directory, `incoming-${process.pid}.app`);
  const previous = resolve(directory, `previous-${process.pid}.app`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await retireStagedWorkers(destination);
  await rm(incoming, { recursive: true, force: true });
  execFileSync("ditto", [source, incoming]);
  execFileSync("codesign", ["--verify", "--strict", incoming]);
  try {
    await rename(destination, previous);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(incoming, destination);
  } catch (error) {
    await rename(previous, destination).catch(() => {});
    throw error;
  }
  await rm(previous, { recursive: true, force: true });
  process.env.MACOS_COMPUTER_USE_APP_PATH = destination;
  process.env.MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH = destination;
  return destination;
}

/**
 * Never kill a worker while a Screen Recording confirmation it raised may still be on screen:
 * macOS drops the user's answer when the asking process exits. Polls the worker's passive
 * `consentKeepAlive` status (no capture) until nothing is pending, bounded by `timeoutMs`.
 */
export async function waitForConsentSettled(
  read: () => Promise<Record<string, unknown>>,
  timeoutMs = 330000,
): Promise<{ waitedMs: number; pending: boolean }> {
  const started = Date.now();
  for (;;) {
    const status = (await read().catch(() => ({}))) as {
      consentKeepAlive?: { pending?: boolean };
    };
    const pending = status.consentKeepAlive?.pending === true;
    if (!pending || Date.now() - started >= timeoutMs)
      return { waitedMs: Date.now() - started, pending };
    await sleep(2000);
  }
}

/**
 * Removes a private daemon socket and its lock file once the worker behind it has exited. A
 * worker that is still answering (for example, deferring its exit for a pending capture
 * confirmation) keeps its files. Waits at most `timeoutMs` for the exit.
 */
export async function removeStoppedSocket(
  path: string,
  answers: () => Promise<unknown>,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = await answers().then(
      () => true,
      () => false,
    );
    if (!alive) {
      await rm(path, { force: true });
      await rm(`${path}.lock`, { force: true });
      return true;
    }
    await sleep(200);
  }
  return false;
}

/**
 * A worker keeps running the code it started with; once its bundle is replaced on disk, macOS
 * stops answering its Accessibility calls (empty trees). Before staging a new build, ask every
 * idle worker still running from the staged path to exit. A worker with active tasks refuses and
 * is left alone. Never launches a worker.
 */
async function retireStagedWorkers(destination: string): Promise<void> {
  const executable = `${destination}/Contents/MacOS/${productRuntime() === "rust" ? "mcu-server" : "macos-computer-use-worker"} --daemon `;
  const listing = execFileSync("ps", ["-axo", "command="], {
    encoding: "utf8",
  });
  const sockets = listing
    .split("\n")
    .filter((line) => line.startsWith(executable))
    .map((line) => line.slice(executable.length).trim());
  if (sockets.length === 0) return;
  const { queryWorker } = await import("../src/native.js");
  for (const socket of sockets)
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
}

/**
 * Ends every process whose executable lies under `directory` (a suite's own fixture bundles in
 * this checkout), not only the pids the suite recorded: LaunchServices can start a second
 * instance, and a stray fixture makes another checkout's suite see two apps with one bundle ID.
 * Never touches anything outside `directory`. Synchronous, so it also works in signal handlers.
 */
const endOnExit = new Set<string>();
/**
 * Every exit path of the suite, normal or not, ends the fixtures and helpers it started from
 * `directory` (this checkout's build folder: suites run one at a time under the shared lock).
 */
export function endFixturesOnExit(directory: string): void {
  if (endOnExit.has(directory)) return;
  if (endOnExit.size === 0)
    process.once("exit", () => {
      for (const item of endOnExit) endFixtureProcesses(item);
    });
  endOnExit.add(directory);
}
export function endFixtureProcesses(directory: string): number[] {
  const prefix = `${resolve(directory)}/`;
  const listing = execFileSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  const ended: number[] = [];
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match?.[2].startsWith(prefix)) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    try {
      process.kill(pid, "SIGTERM");
      ended.push(pid);
    } catch {}
  }
  return ended;
}
