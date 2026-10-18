// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/lease-video.ts
// Drives the real MCP server and an isolated worker daemon against two own fixture apps.
// Always (background only): the foreground policy refuses leases and activation without
// activating anything, and session video (both engines, duration bound, turn end, SIGTERM).
// Only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1 (takes the user's focus): the policy is set to
// "always" from the menu-bar item and restored afterwards, then foreground leases (formatted
// paste, key equivalent + pointer restore, two abort paths, busy user) and the menu-bar
// per-app/operator Stop of a recording. Keep the keyboard and pointer still in that mode.
// Writes artifacts/lease-video-<timestamp>/result.json plus recorded .mp4 files and frames.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/lease-video-${stamp}`);
const recordings = resolve(dir, "recordings");
await mkdir(recordings, { recursive: true });
// The one stable test-worker path keeps a single Screen Recording approval for every suite.
const workerApp = await stageTestWorker(root);
// An isolated daemon on this run's private socket.
const socket = socketPath();

type Check = {
  name: string;
  status: "passed" | "failed" | "blocked" | "skipped";
  detail?: unknown;
};
const checks: Check[] = [];
const steps: Record<string, unknown>[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, status: ok ? "passed" : "failed", detail });
  if (!ok) console.error(`FAILED: ${name} ${JSON.stringify(detail)}`);
}
function blocked(name: string, detail: unknown) {
  checks.push({ name, status: "blocked", detail });
}
function skipped(name: string, detail: unknown = foregroundSkipReason) {
  checks.push({ name, status: "skipped", detail });
}
function run(command: string, args: string[], label: string) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    `${label}: ${result.stdout}${result.stderr}`.slice(0, 2000),
  );
  return result.stdout;
}

// Own fixture apps (one source, two bundle IDs), helpers and the external-input injector.
const fixtureBinary = resolve(dir, "lease-video-fixture");
run(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "e2e/LeaseVideoFixture.swift",
    "-o",
    fixtureBinary,
  ],
  "fixture",
);
const tools = resolve(dir, "lease-video-tools");
run(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/LeaseVideoTools.swift", "-o", tools],
  "tools",
);
const injector = resolve(dir, "external-input");
run(
  "xcrun",
  ["swiftc", "e2e/ExternalInput.swift", "-o", injector],
  "external input",
);
const menuHelper = resolve(dir, "menu");
run("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuHelper], "menu helper");
const roles = ["user", "target"] as const;
const apps: Record<(typeof roles)[number], string> = {
  user: resolve(root, "build/Lease Video User.app"),
  target: resolve(root, "build/Lease Video Target.app"),
};
for (const role of roles) {
  const contents = resolve(apps[role], "Contents");
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  const name = role === "user" ? "Lease Video User" : "Lease Video Target";
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.leasevideo.${role}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>lease-video-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  run(
    "cp",
    [fixtureBinary, resolve(contents, "MacOS/lease-video-fixture")],
    "copy",
  );
  signForTests(apps[role]);
}

type FixtureState = {
  pid: number;
  active: boolean;
  activations: number;
  firstResponder: string;
  selection: { location?: number; length?: number };
  richText: string;
  boldText: string;
  shortcutCount: number;
  warps: { fromX: number; fromY: number; toX: number; toY: number }[];
  events: { type: number; key: number; flags: number; active: boolean }[];
  animationFrame: number;
};
const statePath = (role: string) => resolve(dir, `${role}-state.json`);
const state = async (role: "user" | "target"): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath(role), "utf8"));
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  timeout = 8000,
): Promise<T> {
  const end = Date.now() + timeout;
  let last: T | undefined;
  while (Date.now() < end) {
    try {
      last = await read();
      if (matches(last)) return last;
    } catch {}
    await Bun.sleep(30);
  }
  throw new Error(`Timed out: ${label} ${JSON.stringify(last)?.slice(0, 600)}`);
}
function clipboard(operation: string, data: Record<string, unknown> = {}) {
  const result = spawnSync(resolve(root, "dist/clipboard-bridge"), {
    input: JSON.stringify({ operation, ...data }),
    encoding: "utf8",
    // The user's clipboard can exceed spawnSync's 1 MB default (an image, a long document).
    maxBuffer: 256 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true, `clipboard ${operation}`);
  return parsed.result;
}
function probe(file: string) {
  return JSON.parse(
    execFileSync(tools, ["probe", file, resolve(dir, "frames")], {
      encoding: "utf8",
    }),
  ) as {
    playable: boolean;
    durationSeconds: number;
    decodedFrames: number;
    changedFrames: number;
    firstLastMeanDifference: number;
    readerStatus: string;
    width: number;
    height: number;
  };
}

const client = new Client({ name: "lease-video-e2e", version: "0.1.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    cwd: dir,
    stderr: "pipe",
    env: {
      ...process.env,
      MACOS_COMPUTER_USE_APP_PATH: workerApp,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
      MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    } as Record<string, string>,
  }),
);
type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string };
};
async function call(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const result = await client.callTool({ name, arguments: args });
  const structured = result.structuredContent as Result | undefined;
  const row = structured ?? {
    ok: !result.isError,
    data: {},
    content: result.content,
  };
  steps.push({ at: new Date().toISOString(), name, args, result: row });
  return {
    ok: structured?.ok ?? !result.isError,
    data: structured?.data ?? {},
    error: structured?.error,
  };
}
async function js(code: string): Promise<string> {
  const result = await client.callTool({ name: "js", arguments: { code } });
  const text = (result.content as { type: string; text?: string }[])
    .map((item) => item.text ?? "")
    .join("\n");
  steps.push({ at: new Date().toISOString(), name: "js", code, text });
  return text;
}
const permissions = async () => (await call("macos_permissions")).data;
const pointer = async () =>
  (await permissions()).hardwarePointer as { x: number; y: number };
const samePoint = (
  a: { x: number; y: number },
  b: { x: number; y: number },
  tolerance = 0.6,
) => Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance;
/** A fresh observation whose input monitor is quiet and acknowledged. */
async function observeTarget() {
  let data: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 12; attempt++) {
    data = (await call("macos_observe", { app: String(pids.target) })).data;
    const intervention = data.intervention as
      | { requiresRequery?: boolean }
      | undefined;
    if (intervention?.requiresRequery === false) break;
    await Bun.sleep(800);
  }
  return data as { observationId: string };
}
async function userRestored(label: string, before: FixtureState) {
  const after = await until(
    () => state("user"),
    (row) => row.active && row.firstResponder === "lease-user-field",
    `${label}: user app active with its field focused`,
    4000,
  ).catch(() => undefined);
  const now = await state("user");
  check(
    `${label}: user app frontmost again with the same focused field`,
    Boolean(after),
    {
      firstResponder: now.firstResponder,
      active: now.active,
    },
  );
  check(
    `${label}: frontmost pid is the user app`,
    Number((await permissions()).frontmostPid) === pids.user,
  );
  check(
    `${label}: same text selection in the user field`,
    now.selection.location === before.selection.location &&
      now.selection.length === before.selection.length,
    { before: before.selection, after: now.selection },
  );
}
function hidIdle() {
  return JSON.parse(execFileSync(tools, ["idle"], { encoding: "utf8" })) as {
    seconds: number;
    pointerSeconds: number;
  };
}
/** Leases wait for an idle user anyway; waiting here keeps a person at the Mac from failing steps. */
async function quietUser(label: string) {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    if (hidIdle().seconds >= 1.5) return;
    await Bun.sleep(250);
  }
  steps.push({ userNotQuiet: label });
}
/** A pointer check means nothing if the person at the Mac moved the pointer during the step. */
function pointerCheck(
  name: string,
  ok: boolean,
  startedAt: number,
  detail: Record<string, unknown>,
) {
  if (!ok && hidIdle().pointerSeconds * 1000 < Date.now() - startedAt)
    blocked(name, {
      reason: "the user moved the pointer during this step",
      ...detail,
    });
  else check(name, ok, detail);
}
function shiftReleased(events: FixtureState["events"]) {
  const flags = events.filter((event) => event.type === 12);
  const down = flags.findIndex((event) => (event.flags & 0x20000) !== 0);
  return (
    down >= 0 &&
    flags.slice(down + 1).some((event) => (event.flags & 0x20000) === 0)
  );
}
function workerCommand(pid: number) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
  } catch {
    return "";
  }
}

const pids = { user: 0, target: 0 };
const focusBefore = frontmostApp();
/** True when a test app took the foreground; a user switching apps is only recorded. */
function focusChanged(label: string) {
  try {
    const result = assertUserFocusKept(focusBefore, label);
    if (result.userSwitched) steps.push({ userSwitchedApps: label, ...result });
    return false;
  } catch (error) {
    steps.push({ focusTaken: label, error: String(error) });
    return true;
  }
}
let originalPolicy: { mode: string; idleSeconds: number } | undefined;
let policyChanged = false;
const policyTitles: Record<string, (idle: number) => string> = {
  never: () => "Never bring apps to the front",
  when_idle: (idle) => `Only when I'm away (${idle} s idle)`,
  always: () => "Always allow",
};
/** Only the user (here: the opted-in test process, through the menu bar like a user) sets it. */
async function setPolicy(mode: string) {
  const title = policyTitles[mode]?.(originalPolicy?.idleSeconds ?? 30);
  const pid = Number((await permissions()).pid);
  const result = JSON.parse(
    spawnSync(menuHelper, ["menu", String(pid), "Apps in front", title ?? ""], {
      encoding: "utf8",
    }).stdout || "{}",
  );
  const now = ((await permissions()).foregroundPolicy as { mode?: string })
    ?.mode;
  check(`menu-bar item set the foreground policy to ${mode}`, now === mode, {
    menu: result,
    now,
  });
  policyChanged = now !== originalPolicy?.mode;
}
// LEASE_VIDEO_SECTIONS=lease or =video runs one half; the default runs both.
const sections = new Set(
  (process.env.LEASE_VIDEO_SECTIONS ?? "lease,video").split(","),
);
let originalFrontmost = 0;
let originalClipboard: unknown;
const owned = {
  items: [
    {
      entries: [
        { mimeType: "text/plain", text: "lease-video owned clipboard" },
      ],
    },
  ],
};
let fatal: string | undefined;
let screenRecording = false;
let targetWindow = 0;
try {
  const initial = await permissions();
  assert.equal(
    initial.accessibility,
    true,
    "Accessibility permission required; UI verification blocked",
  );
  screenRecording = initial.screenRecording === true;
  originalFrontmost = Number(initial.frontmostPid);
  originalPolicy = initial.foregroundPolicy as typeof originalPolicy;
  // Only the foreground lease paste touches the clipboard.
  if (foregroundTests) {
    originalClipboard = clipboard("read"); // memory only, never written to evidence
    clipboard("write", owned);
  }
  steps.push({ worker: { pid: initial.pid, buildId: initial.buildId } });

  execFileSync("open", [
    "-g",
    "-n",
    apps.target,
    "--args",
    statePath("target"),
  ]);
  pids.target = (
    await until(
      () => state("target"),
      (row) => row.pid > 0,
      "target",
    )
  ).pid;
  await until(
    async () =>
      (await call("macos_observe", { app: String(pids.target) })).data as {
        elements?: { role: string }[];
      },
    (row) => Boolean(row.elements?.some((item) => item.role === "AXTextArea")),
    "target editor in the accessibility tree",
  );
  targetWindow = Number(
    (
      (await call("macos_observe", { app: String(pids.target) })).data
        .windows as { windowId: number }[]
    )[0]?.windowId,
  );
  steps.push({ fixtures: pids, targetWindow, pointer: await pointer() });
  check(
    "launching the background target kept the user's foreground",
    !focusChanged("target launch"),
  );

  // P. The user's foreground policy, readable but never settable by callers.
  check(
    "macos_permissions reports the foreground policy",
    ["never", "when_idle", "always"].includes(originalPolicy?.mode ?? ""),
    originalPolicy,
  );
  if (originalPolicy?.mode !== "never")
    skipped(
      "policy refusals",
      `the user's policy is ${originalPolicy?.mode}; refusal checks need the default "never"`,
    );
  else {
    const targetP = await state("target");
    const leaseRefused = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
      foreground: "lease",
    });
    check(
      "policy never refuses a direct-tool lease",
      leaseRefused.error?.code === "foreground_blocked_by_policy",
      leaseRefused.error,
    );
    // delivery "foreground" on a background app (docs/features/tool-loop.md, section 6): refused
    // with the exact alternative, and a background shortcut refusal names the route the policy allows.
    const deliveryRefused = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
      delivery: "foreground",
    });
    check(
      'policy never refuses delivery "foreground" and names delivery "background"',
      deliveryRefused.error?.code === "foreground_blocked_by_policy" &&
        deliveryRefused.error.message.includes('delivery "background"'),
      deliveryRefused.error,
    );
    const shortcutRefused = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
    });
    check(
      "a background shortcut refusal says the policy keeps the app in the background",
      shortcutRefused.error?.code === "shortcut_requires_foreground" &&
        shortcutRefused.error.message.includes('"never"') &&
        !shortcutRefused.error.message.includes("activate the app"),
      shortcutRefused.error,
    );
    const activateRefused = await call("macos_activate_app", {
      app: String(pids.target),
    });
    check(
      "policy never refuses macos_activate_app",
      activateRefused.error?.code === "foreground_blocked_by_policy",
      activateRefused.error,
    );
    const cuaRefused = await js(
      `globalThis.target = await cua.getApp(${JSON.stringify(String(pids.target))}); const out = []; for (const run of [() => target.paste("**x**", {format:"md", foreground:"lease"}), () => target.activate()]) { try { await run(); out.push("ran"); } catch (error) { out.push(String(error?.message ?? error).includes("foreground_blocked_by_policy") ? "foreground_blocked_by_policy" : String(error?.message ?? error).slice(0, 120)); } } nodeRepl.write("RESULT:" + JSON.stringify(out));`,
    );
    check(
      "policy never refuses cua leases and app.activate()",
      cuaRefused.includes(
        'RESULT:["foreground_blocked_by_policy","foreground_blocked_by_policy"]',
      ),
      cuaRefused.slice(-300),
    );
    const policyAgain = (await permissions()).foregroundPolicy as {
      mode?: string;
    };
    const targetAfterP = await state("target");
    check(
      "refusals activated and sent nothing",
      targetAfterP.activations === targetP.activations &&
        targetAfterP.shortcutCount === targetP.shortcutCount &&
        policyAgain?.mode === "never",
      { before: targetP.activations, after: targetAfterP.activations },
    );
    check(
      "policy refusals kept the user's foreground",
      !focusChanged("policy refusals"),
    );
  }

  // A–F. Foreground leases: they take the user's focus, so they need explicit opt-in.
  if (!foregroundTests) skipped("foreground lease steps A-F");
  else {
    await setPolicy("always");
    execFileSync("open", ["-g", "-n", apps.user, "--args", statePath("user")]);
    pids.user = (
      await until(
        () => state("user"),
        (row) => row.pid > 0,
        "user",
      )
    ).pid;
    await call("macos_activate_app", { app: String(pids.user) });
    const userBefore = await until(
      () => state("user"),
      (row) => row.active && row.firstResponder === "lease-user-field",
      "user app frontmost with focused field",
    );
    const refusal = await js(
      `globalThis.target = await cua.getApp(${JSON.stringify(String(pids.target))}); try { await target.paste("**base**", {format:"md"}); nodeRepl.write("RESULT:pasted"); } catch (error) { nodeRepl.write("RESULT:" + error.message); }`,
    );
    check(
      "background formatted paste is refused without a lease",
      refusal.includes("rich_paste_requires_foreground"),
    );
    const shortcut = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
    });
    check(
      "background key equivalent without a menu item is refused without a lease",
      shortcut.error?.code === "shortcut_requires_foreground",
      shortcut.error,
    );

    // B. Lease: formatted paste through cua with the default 2 s idle threshold.
    await quietUser("B");
    const startedB = Date.now();
    const pointerB = await pointer();
    const targetB = await state("target");
    const pasted = await js(
      `for (let i = 0; i < 12; i++) { const s = await target.getAXState({emit:false, disableDiffing:true}); if (!s.includes("External input interrupted")) break; await new Promise((r) => setTimeout(r, 800)); } try { await target.paste("**Lease bold** plain tail", {format:"md", foreground:"lease"}); nodeRepl.write("RESULT:" + JSON.stringify(await target.getLastLease())); } catch (error) { nodeRepl.write("ERROR:" + error.message); }`,
    );
    const leaseText = pasted.match(/RESULT:(\{.*\})/s)?.[1];
    check(
      "lease paste returned a lease report",
      Boolean(leaseText),
      pasted.slice(-600),
    );
    const lease = leaseText ? JSON.parse(leaseText) : {};
    // Diagnostics: input monitor sources and the user's idle time when the lease failed.
    if (!leaseText)
      steps.push({ idle: hidIdle(), ...(await call("macos_feedback")).data });
    const targetAfterB = await until(
      () => state("target"),
      (row) => row.richText.includes("plain tail"),
      "pasted text in target",
    ).catch(() => state("target"));
    check(
      "bold survived the leased formatted paste",
      targetAfterB.boldText.includes("Lease bold") &&
        !targetAfterB.boldText.includes("plain tail"),
      { richText: targetAfterB.richText, boldText: targetAfterB.boldText },
    );
    check(
      "target was activated exactly once for the lease",
      targetAfterB.activations === targetB.activations + 1,
      { before: targetB.activations, after: targetAfterB.activations },
    );
    await userRestored("lease paste", userBefore);
    const pointerAfterB = await pointer();
    pointerCheck(
      "pointer unchanged after lease paste",
      samePoint(pointerAfterB, pointerB),
      startedB,
      { before: pointerB, after: pointerAfterB },
    );
    check(
      "lease paste reports restoration and timings",
      lease.activated === true &&
        lease.restored?.app === "restored" &&
        ["same", "refocused"].includes(lease.restored?.element) &&
        ["same", "refocused"].includes(lease.restored?.window) &&
        lease.restored?.pointer === "unchanged" &&
        lease.timings?.foregroundMs > 0,
      lease,
    );
    // Restoration completes right after the paste returns; types only in evidence, never contents.
    const restoredClipboard = await until(
      async () => clipboard("read") as typeof owned,
      (value) => JSON.stringify(value) === JSON.stringify(owned),
      "clipboard restored",
      2000,
    ).catch(() => clipboard("read") as typeof owned);
    check(
      "clipboard restored after leased paste",
      JSON.stringify(restoredClipboard) === JSON.stringify(owned),
      (restoredClipboard?.items ?? []).map((item) =>
        item.entries.map((entry) => entry.mimeType),
      ),
    );

    // C. Lease: key equivalent without a menu item (direct tool); the target warps the pointer
    // like a game capturing the cursor, and the lease warps it back.
    await quietUser("C");
    const observationC = await observeTarget();
    const startedC = Date.now();
    const pointerC = await pointer();
    const keyLease = await call("macos_press_key", {
      observationId: observationC.observationId,
      key: "cmd+k",
      foreground: "lease",
      leaseIdleMs: 1000,
    });
    const reportC = keyLease.data.lease as {
      restored?: Record<string, string>;
      timings?: Record<string, number>;
    };
    const targetC = await until(
      () => state("target"),
      (row) => row.shortcutCount > 0,
      "target handled the leased key equivalent",
      3000,
    ).catch(() => state("target"));
    check("leased key equivalent was dispatched", keyLease.ok, keyLease.error);
    check(
      "target handled the key equivalent once and moved the pointer",
      targetC.shortcutCount === 1 &&
        targetC.warps.length === 1 &&
        Math.abs((targetC.warps[0]?.toX ?? 0) - pointerC.x - 60) < 1,
      { shortcutCount: targetC.shortcutCount, warps: targetC.warps, pointerC },
    );
    const pointerAfterC = await pointer();
    pointerCheck(
      "lease warped the pointer back to where it was",
      // A warped cursor lands on whole points; the worker allows 1.5 pt the same way.
      samePoint(pointerAfterC, pointerC, 1.5) &&
        reportC?.restored?.pointer === "restored",
      startedC,
      { report: reportC, before: pointerC, after: pointerAfterC },
    );
    await userRestored("lease shortcut", userBefore);

    // C2. delivery "foreground" on the background target runs as a lease under "always"
    // (docs/features/tool-loop.md, section 6): one activation, the user's app back afterwards.
    await quietUser("C2");
    const beforeC2 = await state("target");
    const upgraded = await call("macos_press_key", {
      observationId: (await observeTarget()).observationId,
      key: "cmd+k",
      delivery: "foreground",
      leaseIdleMs: 1000,
    });
    const targetC2 = await until(
      () => state("target"),
      (row) => row.shortcutCount > beforeC2.shortcutCount,
      "target handled the key sent with delivery foreground",
      3000,
    ).catch(() => state("target"));
    check(
      'delivery "foreground" ran as a foreground lease',
      upgraded.ok &&
        upgraded.data.deliveryUpgrade === "foreground_lease" &&
        (upgraded.data.lease as { activated?: boolean } | undefined)
          ?.activated === true &&
        targetC2.shortcutCount === beforeC2.shortcutCount + 1 &&
        targetC2.activations === beforeC2.activations + 1,
      { result: upgraded.data, error: upgraded.error },
    );
    await userRestored("delivery foreground", userBefore);

    // D. Abort: external-process input to the leased target (intervention monitor).
    await quietUser("D");
    const observationD = await observeTarget();
    const eventsBeforeD = (await state("target")).events.length;
    const pendingD = call("macos_press_key", {
      observationId: observationD.observationId,
      key: "shift",
      durationMs: 5000,
      foreground: "lease",
      leaseIdleMs: 1000,
    });
    await until(
      () => state("target"),
      (row) =>
        row.events
          .slice(eventsBeforeD > 50 ? 0 : eventsBeforeD)
          .some(
            (event) =>
              event.type === 12 &&
              (event.flags & 0x20000) !== 0 &&
              event.active,
          ),
      "held shift reached the leased target",
    );
    const injectedAt = Date.now();
    execFileSync(injector, [String(pids.target)]);
    const abortD = await pendingD;
    const targetD = await until(
      () => state("target"),
      (row) => shiftReleased(row.events),
      "held shift released after external input",
      3000,
    ).catch(() => state("target"));
    check(
      "external input to the target aborts the leased action",
      !abortD.ok &&
        [
          "user_interaction_active",
          "user_intervention_requires_observation",
        ].includes(abortD.error?.code ?? "") &&
        Boolean(abortD.error?.message.includes("Foreground lease ended")),
      { error: abortD.error, abortedAfterMs: Date.now() - injectedAt },
    );
    check(
      "held shift was released after the abort",
      shiftReleased(targetD.events),
    );
    await userRestored("external-input abort", userBefore);
    check(
      "no modifier latched after external-input abort",
      Number((await permissions()).modifierFlags) === 0,
    );

    // E. Abort: OS-delivered pointer input at the HID tap during the lease (lease input guard).
    await quietUser("E");
    const observationE = await observeTarget();
    const eventsBeforeE = (await state("target")).events.length;
    const pendingE = call("macos_press_key", {
      observationId: observationE.observationId,
      key: "shift",
      durationMs: 5000,
      foreground: "lease",
      leaseIdleMs: 1000,
    });
    await until(
      () => state("target"),
      (row) =>
        row.events
          .slice(eventsBeforeE > 50 ? 0 : eventsBeforeE)
          .some(
            (event) =>
              event.type === 12 &&
              (event.flags & 0x20000) !== 0 &&
              event.active,
          ),
      "held shift reached the leased target (E)",
    );
    execFileSync(tools, ["hid-move", "250", "50"]);
    const abortE = await pendingE;
    const targetE = await until(
      () => state("target"),
      (row) => shiftReleased(row.events.slice(-10)),
      "held shift released after pointer input",
      3000,
    ).catch(() => state("target"));
    check(
      "pointer input during the lease aborts the leased action",
      !abortE.ok &&
        ["user_input_during_lease", "user_interaction_active"].includes(
          abortE.error?.code ?? "",
        ),
      abortE.error,
    );
    // The lease's input guard and the per-app intervention monitor both watch for the user;
    // whichever sees the pointer first stops the action (the monitor won on a macOS 27 VM).
    steps.push({
      pointerAbortSource:
        abortE.error?.code === "user_input_during_lease"
          ? "lease input guard"
          : "intervention monitor",
    });
    check(
      "held shift was released after the pointer abort",
      shiftReleased(targetE.events.slice(-10)),
    );
    await userRestored("pointer abort", userBefore);

    // F. A busy user: no idle window within the timeout, nothing activated or sent.
    await Bun.sleep(1200);
    const targetF = await state("target");
    const observationF = await observeTarget();
    const mover = spawn(tools, ["hid-move", "3000", "100"], {
      stdio: "ignore",
    });
    await Bun.sleep(150);
    const busy = await call("macos_press_key", {
      observationId: observationF.observationId,
      key: "cmd+k",
      foreground: "lease",
      leaseIdleMs: 1000,
      leaseTimeoutMs: 1500,
    });
    await new Promise((done) => mover.once("exit", done));
    const targetAfterF = await state("target");
    check(
      "busy user fails user_not_idle",
      busy.error?.code === "user_not_idle",
      busy.error,
    );
    check(
      "nothing activated or sent while the user was busy",
      targetAfterF.activations === targetF.activations &&
        targetAfterF.shortcutCount === targetF.shortcutCount,
    );
    check(
      "user app stayed frontmost while busy",
      Number((await permissions()).frontmostPid) === pids.user,
    );
    if (originalFrontmost)
      await call("macos_activate_app", { app: String(originalFrontmost) });
    await setPolicy(originalPolicy?.mode ?? "never");
  }
  // G. Session video.
  if (!sections.has("video")) {
    steps.push({ skipped: "video" });
  } else if (!screenRecording) {
    blocked(
      "session video",
      "Screen Recording permission is not granted to the worker",
    );
  } else {
    const record = (args: Record<string, unknown>) =>
      call("macos_record", args);
    type Recording = {
      recordingId: string;
      state: string;
      path: string;
      finalPath: string;
      stopReason?: string;
      engine: string;
      bytes: number;
      error?: unknown;
    };
    const verifyFile = (
      label: string,
      recording: Recording | undefined,
      seconds: [number, number],
    ) => {
      const finished = recording?.state === "finished";
      const file = recording?.path ?? "";
      const media = finished && existsSync(file) ? probe(file) : undefined;
      check(
        `${label}: finished as .mp4 without a partial file`,
        finished &&
          file.endsWith(".mp4") &&
          !file.endsWith(".partial.mp4") &&
          !existsSync(file.replace(/\.mp4$/, ".partial.mp4")),
        recording,
      );
      check(
        `${label}: playable mp4 with the expected duration`,
        Boolean(
          media?.playable &&
            media.readerStatus === "completed" &&
            media.durationSeconds >= seconds[0] &&
            media.durationSeconds <= seconds[1],
        ),
        media,
      );
      return media;
    };
    // SCRecordingOutput exists from macOS 15; before that the worker refuses it by design.
    const osMajor = Number(
      execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).split(
        ".",
      )[0],
    );
    if (osMajor < 15) {
      const refused = await record({
        action: "start",
        app: String(pids.target),
        windowId: targetWindow,
        engine: "recording_output",
        directory: recordings,
      });
      check(
        "recording_output is refused before macOS 15",
        refused.error?.code === "recording_engine_unavailable",
        refused.error,
      );
    } else {
      // SCRecordingOutput cannot fill secure fields (docs/features/capture-privacy.md, item 21).
      const refused = await record({
        action: "start",
        app: String(pids.target),
        windowId: targetWindow,
        engine: "recording_output",
        directory: recordings,
      });
      check(
        "recording_output is refused: it cannot fill secure fields",
        refused.error?.code === "recording_redaction_unsupported",
        refused.error,
      );
    }
    // auto uses the asset writer on every macOS version.
    for (const engine of ["auto", "asset_writer"]) {
      const requestedAt = Date.now();
      const started = await record({
        action: "start",
        app: String(pids.target),
        windowId: targetWindow,
        engine,
        directory: recordings,
        fps: 15,
      });
      if (!started.ok)
        steps.push({
          windowsAtFailure: (
            await call("macos_observe", { app: String(pids.target) })
          ).data.windows,
        });
      const recording = started.data.recording as Recording | undefined;
      check(
        `${engine}: recording started`,
        started.ok && recording?.state === "recording",
        started.error ?? recording,
      );
      const status = await record({ action: "status" });
      const live = (status.data.recordings as Recording[] | undefined)?.find(
        (row) => row.recordingId === recording?.recordingId,
      );
      check(
        `${engine}: status shows the live recording`,
        live?.state === "recording",
        live,
      );
      // Recording time is what the file must show (15 fps: about 45 frames).
      await Bun.sleep(3000);
      const stopped = await record({
        action: "stop",
        recordingId: recording?.recordingId,
      });
      // At most the wall time from the start request to the stop answer: slow calls in a VM made a
      // fixed upper bound fail (8.6 s in gate-a5787ea's first lease-video run).
      const wallSeconds = (Date.now() - requestedAt) / 1000;
      // macOS 27 adds an untitled "Siri Waveform Orb" dialog window to AppKit apps some time after
      // launch; it must not count as an app window, or calls without windowId fail.
      const windowsAfterStop = (
        await call("macos_observe", { app: String(pids.target) })
      ).data.windows as { windowId: number }[];
      check(
        `${engine}: the single-window target still resolves to one window`,
        windowsAfterStop.length === 1 &&
          windowsAfterStop[0]?.windowId === targetWindow,
        windowsAfterStop,
      );
      const media = verifyFile(
        engine,
        stopped.data.recording as Recording | undefined,
        [2.5, wallSeconds + 0.5],
      );
      check(
        `${engine}: frames show the window changing`,
        Boolean(
          media &&
            media.decodedFrames >= 20 &&
            media.changedFrames >= 10 &&
            media.firstLastMeanDifference > 1,
        ),
        media,
      );
    }
    // Duration bound.
    // Without windowId: the app's one window is chosen.
    const bounded = await record({
      action: "start",
      app: String(pids.target),
      engine: "asset_writer",
      directory: recordings,
      maxDurationMs: 1500,
    });
    const boundedId = (bounded.data.recording as Recording | undefined)
      ?.recordingId;
    const boundedDone = await until(
      async () =>
        (
          (await record({ action: "status" })).data.recordings as Recording[]
        ).find((row) => row.recordingId === boundedId),
      (row) => ["finished", "failed"].includes(row?.state ?? ""),
      "bounded recording stopped by itself",
      6000,
    ).catch(() => undefined);
    check(
      "maxDurationMs stops the recording",
      boundedDone?.stopReason === "max_duration",
      boundedDone,
    );
    verifyFile("max_duration", boundedDone, [1.2, 2.3]);
    // turn_ended, default directory (artifacts/recordings under the server's working directory).
    const turn = await record({ action: "start", app: String(pids.target) });
    const turnId = (turn.data.recording as Recording | undefined)?.recordingId;
    await Bun.sleep(1500);
    await call("turn_ended");
    const turnDone = (
      (await record({ action: "status" })).data.recordings as Recording[]
    ).find((row) => row.recordingId === turnId);
    check(
      "turn_ended stops the recording",
      turnDone?.stopReason === "turn_ended",
      turnDone,
    );
    check(
      "default directory is artifacts/recordings under the server cwd",
      Boolean(turnDone?.path.startsWith(resolve(dir, "artifacts/recordings/"))),
      turnDone?.path,
    );
    verifyFile("turn_ended", turnDone, [1.0, 3.0]);
    // Per-app Stop from the menu-bar item, pressed through Accessibility like a user: opening
    // the menu-bar menu can disturb a full-screen app, so it is a foreground step.
    if (!foregroundTests) skipped("per-app Stop stops the recording");
    else {
      const appStop = await record({
        action: "start",
        app: String(pids.target),
        windowId: targetWindow,
        directory: recordings,
      });
      const appStopId = (appStop.data.recording as Recording | undefined)
        ?.recordingId;
      const appStopStarted = Date.now();
      await Bun.sleep(1500);
      const menu = spawnSync(
        menuHelper,
        [
          "menu",
          String((await permissions()).pid),
          "Lease Video Target",
          "Stop using Lease Video Target",
        ],
        { encoding: "utf8" },
      );
      const menuResult = JSON.parse(menu.stdout || "{}");
      if (menuResult.ok !== true)
        blocked("per-app Stop stops the recording", {
          menu: menuResult,
          note: "the test process needs Accessibility to press the menu",
        });
      else {
        const appStopDone = await until(
          async () =>
            (
              (await record({ action: "status" })).data
                .recordings as Recording[]
            ).find((row) => row.recordingId === appStopId),
          (row) => ["finished", "failed"].includes(row?.state ?? ""),
          "per-app stop",
          // Finalizing may take up to the worker's 8 s finish timeout.
          12000,
        ).catch(() => undefined);
        check(
          "per-app Stop stops the recording",
          appStopDone?.stopReason === "app_stopped_by_user",
          appStopDone,
        );
        // The file lasts from start to the Stop, which opening the menu delays on a slow Mac.
        verifyFile("per-app Stop", appStopDone, [
          1.0,
          (Date.now() - appStopStarted) / 1000 + 0.5,
        ]);
      }
    }
    await call("turn_ended");
    // Worker exit: SIGTERM to the isolated daemon finalizes the file before exiting.
    const exiting = await record({
      action: "start",
      app: String(pids.target),
      windowId: targetWindow,
      directory: recordings,
      engine: "asset_writer",
    });
    const exitingRow = exiting.data.recording as Recording | undefined;
    await Bun.sleep(1500);
    const daemonPid = Number((await permissions()).pid);
    assert.ok(
      workerCommand(daemonPid).includes(socket),
      "only signal the isolated daemon",
    );
    process.kill(daemonPid, "SIGTERM");
    await until(
      async () => {
        try {
          process.kill(daemonPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      Boolean,
      "daemon exited after SIGTERM",
      15000,
    );
    const finalPath = exitingRow?.finalPath ?? "";
    check(
      "SIGTERM finalized the recording before the worker exited",
      existsSync(finalPath) &&
        !existsSync(finalPath.replace(/\.mp4$/, ".partial.mp4")),
      { finalPath, files: await readdir(recordings) },
    );
    const exitMedia = existsSync(finalPath) ? probe(finalPath) : undefined;
    check(
      "SIGTERM recording is playable",
      Boolean(
        exitMedia?.playable &&
          exitMedia.readerStatus === "completed" &&
          exitMedia.durationSeconds >= 1,
      ),
      exitMedia,
    );
    // Operator Stop (a fresh daemon starts on the next call); the menu is a foreground step.
    const operator = await record({
      action: "start",
      app: String(pids.target),
      windowId: targetWindow,
      directory: recordings,
    });
    const operatorId = (operator.data.recording as Recording | undefined)
      ?.recordingId;
    check(
      "recording starts again on a fresh daemon",
      operator.ok,
      operator.error,
    );
    await Bun.sleep(1500);
    const freshPid = Number((await permissions()).pid);
    const stopAll = !foregroundTests
      ? undefined
      : JSON.parse(
          spawnSync(
            menuHelper,
            ["menu", String(freshPid), "Stop all computer use"],
            { encoding: "utf8" },
          ).stdout || "{}",
        );
    if (!stopAll) {
      skipped("operator Stop stops the recording");
      const stopped = await record({ action: "stop", recordingId: operatorId });
      verifyFile(
        "stop on a fresh daemon",
        stopped.data.recording as Recording | undefined,
        [1.0, 4.0],
      );
    } else if (stopAll.ok !== true)
      blocked("operator Stop stops the recording", stopAll);
    else {
      // Stop all also pauses computer use, which refuses every call (status too) until Resume.
      await Bun.sleep(1000);
      const resumed = JSON.parse(
        spawnSync(
          menuHelper,
          ["menu", String(freshPid), "Resume computer use"],
          {
            encoding: "utf8",
          },
        ).stdout || "{}",
      );
      steps.push({ resumeAfterOperatorStop: resumed });
      const operatorDone = await until(
        async () =>
          (
            (await record({ action: "status" })).data.recordings as Recording[]
          ).find((row) => row.recordingId === operatorId),
        (row) => ["finished", "failed"].includes(row?.state ?? ""),
        "operator stop",
        12000,
      ).catch(() => undefined);
      check(
        "operator Stop stops the recording",
        operatorDone?.stopReason === "operator_stop",
        operatorDone,
      );
      verifyFile("operator Stop", operatorDone, [1.0, 4.0]);
    }
  }
} catch (error) {
  fatal =
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  console.error(fatal);
} finally {
  if (policyChanged) {
    // Fallback after a failure: the status item is visible while a task is active.
    await call("macos_observe", { app: String(pids.target) }).catch(() => {});
    if (foregroundTests && originalFrontmost)
      await call("macos_activate_app", {
        app: String(originalFrontmost),
      }).catch(() => {});
    await setPolicy(originalPolicy?.mode ?? "never").catch((error) =>
      check("restored the user's foreground policy", false, String(error)),
    );
  }
  await call("turn_ended").catch(() => {});
  for (const role of roles) {
    const pid = pids[role];
    if (pid && workerCommand(pid).includes(apps[role]))
      process.kill(pid, "SIGTERM");
  }
  if (originalClipboard)
    clipboard("write", originalClipboard as Record<string, unknown>);
  check("the suite kept the user's foreground", !focusChanged("end of suite"));
  const daemon = await permissions().catch(() => undefined);
  await client.close().catch(() => {});
  if (daemon?.pid && workerCommand(Number(daemon.pid)).includes(socket)) {
    try {
      process.kill(Number(daemon.pid), "SIGTERM");
    } catch {}
  }
  const counts = {
    passed: checks.filter((row) => row.status === "passed").length,
    failed: checks.filter((row) => row.status === "failed").length,
    blocked: checks.filter((row) => row.status === "blocked").length,
    skipped: checks.filter((row) => row.status === "skipped").length,
  };
  const passed = !fatal && counts.failed === 0;
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      { passed, counts, fatal, worker: workerApp, checks, steps },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ passed, counts, artifact: resolve(dir, "result.json") }),
  );
  process.exit(passed ? 0 : 1);
}
