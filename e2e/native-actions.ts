import {
  alive,
  center,
  classify,
  deleteFixtureDomain,
  domain,
  fieldValue,
  find,
  probeText,
  until,
} from "./native-actions-support.js";

export {
  alive,
  center,
  classify,
  deleteFixtureDomain,
  domain,
  fieldValue,
  find,
  probeText,
  until,
};

import type {
  Element,
  FixtureEvent,
  FixtureState,
  Observation,
  Reply,
} from "./native-actions-support.js";

export type { Element, FixtureEvent, FixtureState, Observation, Reply };

// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/native-actions.ts
// Typing safeguards, focused targets, drag paths, hover, context menus and quitting through the
// real MCP server and an isolated worker daemon, against e2e/NativeActionsFixture.swift
// (docs/features/native-actions.md). Background only: nothing is activated. Preference writes
// touch only the fixture's own domain. Writes artifacts/native-actions-<timestamp>/result.json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  type FrontmostApp,
  frontmostApp,
} from "./focus-guard.js";
import { phase1 } from "./native-actions-phase-01.js";
import { phase2 } from "./native-actions-phase-02.js";
import { phase3 } from "./native-actions-phase-03.js";
import { phase4 } from "./native-actions-phase-04.js";
import { phase5 } from "./native-actions-phase-05.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(
  root,
  `artifacts/native-actions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
export const socket = socketPath();
export const workerApp = await stageTestWorker(root);
export const fixtureApp = resolve(root, "build/Native Actions Fixture.app");

export const journalDir = resolve(
  homedir(),
  "Library/Application Support/macos-computer-use/substitutions",
  ...(productRuntime() === "rust" ? ["rust"] : []),
);
export const statePath = resolve(dir, "fixture-state.json");

await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await writeFile(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${domain}</string><key>CFBundleName</key><string>Native Actions Fixture</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "-framework",
    "WebKit",
    "e2e/NativeActionsFixture.swift",
    "-o",
    `${fixtureApp}/Contents/MacOS/native-actions-fixture`,
  ],
  { cwd: root, stdio: "pipe" },
);
signForTests(fixtureApp);
// Input from another process, as e2e/intervention.ts sends it (never hardware input).
export const injector = resolve(dir, "external-input");
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "pipe",
});
signForTests(injector);

export const checks: {
  name: string;
  ok: boolean;
  detail?: unknown;
  error?: string;
}[] = [];
export const calls: Record<string, unknown>[] = [];
export const substitutionTable: Record<string, unknown>[] = [];
export const hoverTable: Record<string, unknown>[] = [];
export const contextMenuTable: Record<string, unknown>[] = [];
export const typingRows: Record<string, unknown>[] = [];
export const menuInputTable: Record<string, unknown>[] = [];
/** The user's own input that interrupted a section-7 menu case (the case then ran once more). */
export const hardwareInterruptions: Record<string, unknown>[] = [];
export const unverified: string[] = [];
let recoveryFailure: string | undefined;
export function stopAfterRecoveryFailure(reason: string) {
  recoveryFailure = reason;
}
// --only=<text>: run only the checks whose name contains it (the fixture setup always runs).
export const only = process.argv
  .find((item) => item.startsWith("--only="))
  ?.slice(7);
export async function check(name: string, body: () => Promise<unknown>) {
  if (recoveryFailure)
    throw new Error(
      `Worker recovery failed; later cases were not dispatched: ${recoveryFailure}`,
    );
  if (only && !name.includes(only) && !name.startsWith("user focus kept")) {
    checks.push({ name, ok: true, detail: { skipped: `--only=${only}` } });
    return;
  }
  try {
    checks.push({ name, ok: true, detail: await body() });
  } catch (error) {
    checks.push({
      name,
      ok: false,
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
}
export const statePaths = new Map<string, string>([["main", statePath]]);
export const state = async (which = "main"): Promise<FixtureState> =>
  JSON.parse(await readFile(statePaths.get(which) ?? statePath, "utf8"));

/** Sends a fixture command and waits until the fixture ran it: it deletes the .cmd file before
 * running the lines in the same main-thread turn, then writes its state (every 0.1 s). */
export const fixtureCommand = async (text: string, which = "main") => {
  const path = statePaths.get(which) ?? statePath;
  await writeFile(`${path}.cmd`, text);
  await until(
    async () => existsSync(`${path}.cmd`),
    (pending) => !pending,
    `fixture ran "${text}"`,
  );
  const ran = Date.now();
  await until(
    async () => statSync(path).mtimeMs,
    (written) => written > ran,
    `fixture state after "${text}"`,
  );
};

/** The fixture domain's substitution keys exactly as stored ("absent" when not set). */
export const watchedKeys = [
  "NSAutomaticSpellingCorrectionEnabled",
  "NSAutomaticTextReplacementEnabled",
  "NSAutomaticQuoteSubstitutionEnabled",
  "NSAutomaticDashSubstitutionEnabled",
  "NSAutomaticPeriodSubstitutionEnabled",
  "NSAutomaticCapitalizationEnabled",
  "WebAutomaticSpellingCorrectionEnabled",
  "WebAutomaticTextReplacementEnabled",
  "WebAutomaticQuoteSubstitutionEnabled",
  "WebAutomaticDashSubstitutionEnabled",
  "WebContinuousSpellCheckingEnabled",
];
export function domainState(): Record<string, unknown> {
  let stored: Record<string, unknown> = {};
  try {
    const xml = execFileSync("defaults", ["export", domain, "-"]);
    stored = JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
        input: xml,
        encoding: "utf8",
      }),
    );
  } catch {}
  return Object.fromEntries(
    watchedKeys.map((key) => [key, key in stored ? stored[key] : "absent"]),
  );
}
export const journals = () =>
  existsSync(journalDir)
    ? readdirSync(journalDir).filter(
        (name) => name.startsWith(`${domain}-`) && name.endsWith(".json"),
      )
    : [];
/** Removes the fixture's own preference domain (absent is fine). */

/** The user's settings for this fixture: everything on, one integer, one key absent. */
export function writeFixturePreferences() {
  deleteFixtureDomain();
  for (const key of watchedKeys.filter(
    (key) =>
      key !== "NSAutomaticPeriodSubstitutionEnabled" &&
      key !== "NSAutomaticCapitalizationEnabled",
  ))
    execFileSync("defaults", ["write", domain, key, "-bool", "true"]);
  execFileSync("defaults", [
    "write",
    domain,
    "NSAutomaticCapitalizationEnabled",
    "-int",
    "1",
  ]);
}
export const prior = () => {
  const value = domainState();
  assert.equal(value.NSAutomaticPeriodSubstitutionEnabled, "absent");
  assert.equal(value.NSAutomaticCapitalizationEnabled, 1);
  return value;
};

const workerEnvironment = () =>
  ({
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  }) as Record<string, string>;
const newClient = () =>
  new Client({ name: "native-actions-e2e", version: "0.1.0" });
const newTransport = () =>
  new StdioClientTransport({
    ...productLaunch(root, "mcp", workerEnvironment()),
    stderr: "pipe",
  });
export let client = newClient();
export let transport = newTransport();
export async function connectIndependent() {
  const independent = newClient();
  await independent.connect(newTransport());
  return independent;
}
export async function call(name: string, args: Record<string, unknown> = {}) {
  // Record the attempt before transport so a lost reply still has an independent count.
  const entry: Record<string, unknown> = {
    name,
    args: {
      ...args,
      text:
        typeof args.text === "string" ? `${args.text.length} chars` : undefined,
    },
  };
  calls.push(entry);
  try {
    const result = await client.callTool({ name, arguments: args });
    const reply = (result.structuredContent as Reply | undefined) ?? {
      ok: !result.isError,
      data: { content: result.content },
    };
    entry.ok = reply.ok;
    entry.contentTypes = result.content.map((item) => item.type);
    entry.error = reply.error && {
      code: reply.error.code,
      message: reply.error.message,
      // Holder pid, method, client label and timing, so a refusal names what held input.
      ...(reply.error.code === "action_busy"
        ? { holder: reply.error.details }
        : {}),
    };
    return reply;
  } catch (error) {
    entry.ok = false;
    entry.error = { code: "transport_error", message: String(error) };
    throw error;
  }
}
export async function ok(name: string, args: Record<string, unknown> = {}) {
  const reply = await call(name, args);
  assert.equal(reply.ok, true, JSON.stringify(reply.error ?? reply));
  return reply.data ?? {};
}
export async function refused(
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const reply = await call(name, args);
  assert.equal(reply.ok, false, `expected ${code}, got success`);
  assert.equal(reply.error?.code, code, JSON.stringify(reply.error));
  return reply.error;
}

export let fixture: BackgroundApp | undefined;
export const extraApps: BackgroundApp[] = [];
export let passed = false;
export let blocked: string | undefined;
export let baseline: Record<string, unknown> = {};
export const userFront: FrontmostApp = frontmostApp();
export const focusRecords: Record<string, unknown>[] = [];
export async function focusKept(section: string) {
  await check(`user focus kept after ${section}`, async () => {
    const result = assertUserFocusKept(userFront, section);
    focusRecords.push({ section, ...result });
    return result;
  });
}
export const started = Date.now();
export const app = () => String(fixture?.pid ?? 0);
export const observe = async (identity = app()) =>
  (await ok("macos_observe", { app: identity })) as unknown as Observation;

export const eventsSince = async (t: number, kinds?: string[]) =>
  (await state()).events.filter(
    (event) => event.t > t && (!kinds || kinds.includes(event.kind)),
  );
export const fixtureTime = async () => {
  const events = (await state()).events;
  return events.length ? Math.max(...events.map((event) => event.t)) : 0;
};
export const workerPid = async () =>
  Number((await ok("macos_permissions")).pid);

/** Start the replacement explicitly; never replay the action whose reply was lost. */
export async function nextWorker(pid: number) {
  try {
    await until(
      async () => alive(pid),
      (running) => !running,
      "the killed worker exited",
      10000,
    );
    if (productRuntime() === "rust") {
      await client.close().catch(() => undefined);
      const launch = productLaunch(root, "cli", workerEnvironment());
      const child = Bun.spawn([launch.command, "permissions", "--json"], {
        cwd: root,
        env: launch.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      assert.equal(
        exit,
        0,
        `explicit worker restart failed: ${stderr || stdout}`,
      );
      const result = JSON.parse(stdout) as { ok?: boolean };
      assert.equal(result.ok, true, "replacement worker must answer readiness");
      client = newClient();
      transport = newTransport();
      await client.connect(transport);
      calls.push({ name: "explicit_worker_restart", previousPid: pid });
    }
    return await until(
      () => workerPid().catch(() => 0),
      (next) => next > 0 && next !== pid,
      "a new worker answers",
      15000,
    );
  } catch (error) {
    recoveryFailure = String(error);
    throw error;
  }
}
export function killWorker(pid: number, signal: NodeJS.Signals = "SIGKILL") {
  const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  // Only the staged test worker, never an installed or another session's worker.
  assert.ok(command.includes(workerApp), `refusing to signal ${command}`);
  process.kill(pid, signal);
}

// Text that each substitution would change: smart quotes, dash, autocorrect, Text Replacement.

try {
  const { userPrior } = await phase1({
    writeFixturePreferences,
    client,
    transport,
    ok,
    get blocked() {
      return blocked;
    },
    set blocked(value) {
      blocked = value;
    },
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    fixtureApp,
    workerApp,
    statePath,
    state,
    until,
    focusKept,
    get baseline() {
      return baseline;
    },
    set baseline(value) {
      baseline = value;
    },
    prior,
    checks,
    check,
    fixtureCommand,
    observe,
    call,
    calls,
    connectIndependent,
    probeText,
    fieldValue,
    classify,
    domainState,
    substitutionTable,
    journals,
    domain,
    workerPid,
    killWorker,
    nextWorker,
    stopAfterRecoveryFailure,
    refused,
    find,
    fixtureTime,
    eventsSince,
    center,
    app,
  });
  const { interruptions, onceMoreIfUser, UserInterrupted } = await phase2({
    check,
    observe,
    find,
    fixtureTime,
    ok,
    eventsSince,
    hoverTable,
    state,
    refused,
    unverified,
    dir,
    client,
    focusKept,
    hardwareInterruptions,
    call,
    contextMenuTable,
    until,
    center,
  });
  await phase3({
    fixtureCommand,
    observe,
    ok,
    find,
    call,
    interruptions,
    state,
    hardwareInterruptions,
    UserInterrupted,
    typingRows,
    check,
    onceMoreIfUser,
    focusKept,
    center,
    fixtureTime,
    injector,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    eventsSince,
    menuInputTable,
  });
  const { quitInstance } = await phase4({
    root,
    domain,
    fixtureApp,
    dir,
    statePaths,
    extraApps,
    until,
    call,
    check,
    observe,
    refused,
    center,
    find,
    fixtureCommand,
    ok,
    unverified,
    state,
    app,
    fixtureTime,
    eventsSince,
    focusKept,
    client,
    connectIndependent,
    stopAfterRecoveryFailure,
  });
  await phase5({
    check,
    quitInstance,
    calls,
    observe,
    ok,
    center,
    find,
    call,
    refused,
    state,
    extraApps,
    workerPid,
    unverified,
    focusKept,
    fixtureCommand,
    app,
    probeText,
    client,
    started,
    get baseline() {
      return baseline;
    },
    set baseline(value) {
      baseline = value;
    },
    userFront,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    domainState,
    userPrior,
    get passed() {
      return passed;
    },
    set passed(value) {
      passed = value;
    },
    checks,
  });
} catch (error) {
  checks.push({
    name: "suite",
    ok: false,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  await call("turn_ended").catch(() => undefined);
  await client.close().catch(() => undefined);
  for (const instance of [fixture, ...extraApps]) instance?.kill();
  const shutdown = await queryWorker("shutdown_if_idle", socket).catch(
    (error) => String(error),
  );
  await Bun.sleep(300);
  // The fixture's own preference domain only.
  const leftover = journals();
  deleteFixtureDomain();
  const counts = {
    passed: checks.filter((item) => item.ok).length,
    failed: checks.filter((item) => !item.ok).length,
  };
  const os = execFileSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
  }).trim();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        passed,
        blocked,
        counts,
        unverified,
        focus: { user: userFront, records: focusRecords },
        environment: { macOS: os, worker: workerApp, fixture: fixtureApp },
        substitutionTable,
        hoverTable,
        contextMenuTable,
        typingRows,
        menuInputTable,
        hardwareInterruptions,
        leftoverJournals: leftover,
        checks,
        calls,
        shutdown,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed,
      blocked,
      counts,
      artifact: resolve(dir, "result.json"),
    }),
  );
  process.exit(passed ? 0 : 1);
}
