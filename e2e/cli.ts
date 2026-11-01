// The `mcu` CLI against the included native fixture, through real processes:
//   bun e2e/cli.ts   (run under the shared E2E lock; needs `bun run build` first)
// - every command is a separate `node dist/cli.js … --json` process, as a shell user runs it
// - the staged signed test worker runs on a private socket; the first command launches it through
//   LaunchServices like any client
// - the fixture is targeted by PID (another suite's fixture may share its bundle ID), signed with
//   the build's certificate identity, verified, and launched without activation; its own state file
//   is the ground truth for every effect
// - a fake worker socket checks that an action whose answer is lost exits 3 and is not retried
// - a screen watcher (e2e/prompt-watch.ts) proves no permission prompt or worker setup window
//   appeared and the worker never came to the front
// Writes artifacts/cli-<time>/result.json, the CLI's screenshot and the fixture state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { phase1 } from "./cli-phase-01.js";
import { phase2 } from "./cli-phase-02.js";
import { phase3 } from "./cli-phase-03.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
} from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const cli =
  productRuntime() === "rust"
    ? productLaunch(root, "cli").command
    : resolve(root, "dist/cli.js");
assert.ok(existsSync(cli), "Run bun run build");
export const directory = resolve(
  root,
  `artifacts/cli-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
export const app = await stageTestWorker(root);
export const socket = socketPath("cli.sock");
export const statePath = resolve(directory, "fixture-state.json");
export const activityDirectory = resolve(directory, "activity");
// A worker that mcu launches gets the suites' test-only fixture grants and private activity
// timeline, like every other suite's worker (e2e/test-worker.ts sets both on import). Without
// them a test worker would ask the user about the fixture and log to the user's history.
export const testWorkerEnv = {
  ...Object.fromEntries(
    ["MACOS_COMPUTER_USE_E2E_TEST_GRANTS", "MACOS_COMPUTER_USE_E2E_VM"].flatMap(
      (key) => (process.env[key] ? [[key, process.env[key] as string]] : []),
    ),
  ),
  // A fresh suite-owned directory makes the timeline assertion independent of prior sessions.
  MACOS_COMPUTER_USE_ACTIVITY_DIR: activityDirectory,
};
export const focusAtStart = frontmostApp();
export const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
]);
export const started = Date.now();

export const checks: { check: string; passed: boolean; detail?: unknown }[] =
  [];
export const blocked: { check: string; reason: string }[] = [];
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}

export type Run = {
  exit: number;
  json: Record<string, unknown>;
  stdout: string;
  stderr: string;
};
export const transcript: {
  args: string[];
  exit: number;
  ms: number;
  error?: unknown;
}[] = [];
export async function mcu(
  args: string[],
  options: { json?: boolean; env?: Record<string, string> } = {},
): Promise<Run> {
  const begin = Date.now();
  const selected = productLaunch(root, "cli", {
    PATH: process.env.PATH ?? "",
    HOME: homedir(),
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    ...testWorkerEnv,
    ...options.env,
  });
  const child = Bun.spawn(
    [
      selected.command,
      ...selected.args,
      ...args,
      ...(options.json === false ? [] : ["--json"]),
    ],
    {
      cwd: root,
      env: selected.env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exit = await child.exited;
  let json: Record<string, unknown> = {};
  if (options.json !== false)
    try {
      json = JSON.parse(stdout);
    } catch {
      json = { unparsed: stdout };
    }
  transcript.push({
    args,
    exit,
    ms: Date.now() - begin,
    ...(json.error ? { error: json.error } : {}),
  });
  return { exit, json, stdout, stderr };
}
export const data = (run: Run) =>
  (run.json.data ?? {}) as Record<string, unknown>;
export const code = (run: Run) =>
  (run.json.error as { code?: string } | undefined)?.code;
export async function fixtureState(): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch {
    return {};
  }
}
export async function eventually<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < deadline) {
    await Bun.sleep(150);
    value = await read();
  }
  return value;
}
export type Element = {
  role: string;
  title: string;
  value: string;
  description: string;
  selectedTextRange?: { location: number; length: number } | null;
};

// Fixture, compiled like the main native suite but at its own path and signed with the build's
// certificate identity before launch (e2e/sign.ts): ad-hoc code with com.apple.provenance can
// make Gatekeeper show an alert. Without a usable identity the fixture is not launched at all.
export const fixtureBundle = resolve(
  root,
  "build/cli-fixture/macOS Computer Use Fixture.app/Contents",
);
await mkdir(`${fixtureBundle}/MacOS`, { recursive: true });
await Bun.write(
  `${fixtureBundle}/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
for (const command of [
  [
    "xcrun",
    "clang",
    "-c",
    "e2e/AlertProbe.c",
    "-o",
    "build/cli-fixture/AlertProbe.o",
  ],
  [
    "xcrun",
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/Fixture.swift",
    "build/cli-fixture/AlertProbe.o",
    "-o",
    `${fixtureBundle}/MacOS/macos-computer-use-fixture`,
  ],
]) {
  const compile = Bun.spawn(command, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  assert.equal(await compile.exited, 0, command.join(" "));
}
export let fixtureSignature: string | undefined;
export let signingError: string | undefined;
try {
  signForTests(resolve(fixtureBundle, ".."));
  fixtureSignature = spawnSync(
    "codesign",
    ["-dv", resolve(fixtureBundle, "..")],
    {
      encoding: "utf8",
    },
  ).stderr;
} catch (error) {
  signingError = error instanceof Error ? error.message : String(error);
}

export let fixture: BackgroundApp | undefined;
export let fakeActs = 0;
export let cleaned: Promise<void> | undefined;
/** Quits the fixture and stops this suite's worker; also on Ctrl-C or SIGTERM, so nothing leaks. */
export function cleanup(): Promise<void> {
  cleaned ??= (async () => {
    fixture?.kill();
    await cp(statePath, resolve(directory, "fixture-state-final.json")).catch(
      () => {},
    );
    const { queryWorker } = await import("../src/native.js");
    await waitForConsentSettled(() => queryWorker("permissions", socket)).catch(
      () => {},
    );
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
    await removeStoppedSocket(socket, () =>
      queryWorker("permissions", socket),
    ).catch(() => {});
  })();
  return cleaned;
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });
try {
  const { accessible, capturable, pid } = await phase1({
    mcu,
    check,
    code,
    socket,
    directory,
    data,
    app,
    blocked,
    get fixtureSignature() {
      return fixtureSignature;
    },
    set fixtureSignature(value) {
      fixtureSignature = value;
    },
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    fixtureBundle,
    statePath,
    fixtureState,
    get signingError() {
      return signingError;
    },
    set signingError(value) {
      signingError = value;
    },
  });
  await phase2({
    accessible,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    eventually,
    mcu,
    pid,
    data,
    check,
    fixtureState,
    code,
    directory,
    activityDirectory,
    capturable,
    blocked,
  });
  await phase3({
    root,
    fixtureBundle,
    statePath,
    socket,
    accessible,
    blocked,
    fixtureState,
    eventually,
    get fakeActs() {
      return fakeActs;
    },
    set fakeActs(value) {
      fakeActs = value;
    },
    mcu,
    check,
    code,
  });
} finally {
  await cleanup();
  const seen = await watch.stop();
  await writeFile(
    resolve(directory, "prompt-watch.json"),
    `${JSON.stringify(seen, null, 2)}\n`,
  );
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
    seen.prompts.length === 0,
    seen.prompts,
  );
  check(
    "the worker opened no setup or helper window (below the menu bar, 300×200 or larger)",
    seen.setupWindows.length === 0,
    seen.setupWindows,
  );
  check(
    "the worker never became the frontmost app",
    seen.frontmost.length === 0,
    seen.frontmost,
  );
  try {
    check(
      "the user's frontmost app was not taken by a test app",
      true,
      assertUserFocusKept(focusAtStart, "cli suite"),
    );
  } catch (error) {
    check(
      "the user's frontmost app was not taken by a test app",
      false,
      String(error),
    );
  }
}

export async function cp(from: string, to: string) {
  await writeFile(to, await readFile(from));
}

export const failed = checks.filter((item) => !item.passed);
export const result = {
  suite: "cli",
  startedAt: new Date(started).toISOString(),
  durationMs: Date.now() - started,
  app,
  socket,
  passed: checks.length - failed.length,
  failed: failed.length,
  blocked,
  checks,
  transcript,
};
await writeFile(
  resolve(directory, "result.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);
console.error(
  `${result.passed}/${checks.length} passed, ${blocked.length} blocked · ${directory}/result.json`,
);
if (failed.length) process.exitCode = 1;
