// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/desktop-use-mcp/e2e-suite.lock bun e2e/lease-video.ts
// Drives the real MCP server and an isolated worker daemon against two own fixture apps:
// foreground lease (formatted paste, key equivalent + pointer restore, two abort paths, busy
// user) and session video (both engines, duration bound, turn end, per-app Stop, SIGTERM,
// operator Stop). Keep the keyboard and pointer still while it runs; user input aborts leases.
// Writes artifacts/lease-video-<timestamp>/result.json plus recorded .mp4 files and frames.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/lease-video-${stamp}`);
const recordings = resolve(dir, "recordings");
await mkdir(recordings, { recursive: true });
const workerApp =
  process.env.DESKTOP_USE_APP_PATH ??
  resolve(root, "build/Desktop Use Worker.app");
// An isolated daemon; a worktree path would exceed the 104-byte Unix socket limit.
const socket = resolve(
  homedir(),
  `Library/Caches/desktop-use-mcp/lv-${process.pid}.sock`,
);

type Check = {
  name: string;
  status: "passed" | "failed" | "blocked";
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
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.desktop-use.fixture.leasevideo.${role}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>lease-video-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  run(
    "cp",
    [fixtureBinary, resolve(contents, "MacOS/lease-video-fixture")],
    "copy",
  );
  run("codesign", ["--force", "--sign", "-", apps[role]], "sign fixture");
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
      DESKTOP_USE_APP_PATH: workerApp,
      DESKTOP_USE_SOCKET_PATH: socket,
      DESKTOP_USE_WORKER_MODE: "daemon",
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
const permissions = async () => (await call("desktop_permissions")).data;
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
    data = (await call("desktop_observe", { app: String(pids.target) })).data;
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
try {
  const initial = await permissions();
  assert.equal(
    initial.accessibility,
    true,
    "Accessibility permission required; UI verification blocked",
  );
  screenRecording = initial.screenRecording === true;
  originalFrontmost = Number(initial.frontmostPid);
  originalClipboard = clipboard("read"); // memory only, never written to evidence
  clipboard("write", owned);
  steps.push({ worker: { pid: initial.pid, buildId: initial.buildId } });

  execFileSync("open", ["-n", apps.user, "--args", statePath("user")]);
  execFileSync("open", [
    "-g",
    "-n",
    apps.target,
    "--args",
    statePath("target"),
  ]);
  pids.user = (
    await until(
      () => state("user"),
      (row) => row.pid > 0,
      "user",
    )
  ).pid;
  pids.target = (
    await until(
      () => state("target"),
      (row) => row.pid > 0,
      "target",
    )
  ).pid;
  if (!(await state("user")).active)
    await call("desktop_activate_app", { app: String(pids.user) });
  const userBefore = await until(
    () => state("user"),
    (row) => row.active && row.firstResponder === "lease-user-field",
    "user app frontmost with focused field",
  );
  await until(
    async () =>
      (await call("desktop_observe", { app: String(pids.target) })).data as {
        elements?: { role: string }[];
      },
    (row) => Boolean(row.elements?.some((item) => item.role === "AXTextArea")),
    "target editor in the accessibility tree",
  );
  steps.push({ fixtures: pids, pointer: await pointer() });

  // A. Background refusals that the lease exists for.
  if (sections.has("lease")) {
    const refusal = await js(
      `globalThis.target = await cua.getApp(${JSON.stringify(String(pids.target))}); try { await target.paste("**base**", {format:"md"}); nodeRepl.write("RESULT:pasted"); } catch (error) { nodeRepl.write("RESULT:" + error.message); }`,
    );
    check(
      "background formatted paste is refused without a lease",
      refusal.includes("rich_paste_requires_foreground"),
    );
    const shortcut = await call("desktop_press_key", {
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
      `for (let i = 0; i < 12; i++) { const s = await target.getAXState({emit:false, disableDiffing:true}); if (!s.includes("External input interrupted")) break; await new Promise((r) => setTimeout(r, 800)); } try { await target.paste("**Lease bold** plain tail", {format:"md", foreground:"lease"}); nodeRepl.write("RESULT:" + JSON.stringify(target.lastLease)); } catch (error) { nodeRepl.write("ERROR:" + error.message); }`,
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
      steps.push({ idle: hidIdle(), ...(await call("desktop_feedback")).data });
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
    check(
      "clipboard restored after leased paste",
      JSON.stringify(clipboard("read")) === JSON.stringify(owned),
    );

    // C. Lease: key equivalent without a menu item (direct tool); the target warps the pointer
    // like a game capturing the cursor, and the lease warps it back.
    await quietUser("C");
    const observationC = await observeTarget();
    const startedC = Date.now();
    const pointerC = await pointer();
    const keyLease = await call("desktop_press_key", {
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
      samePoint(pointerAfterC, pointerC) &&
        reportC?.restored?.pointer === "restored",
      startedC,
      { report: reportC, before: pointerC, after: pointerAfterC },
    );
    await userRestored("lease shortcut", userBefore);

    // D. Abort: external-process input to the leased target (intervention monitor).
    await quietUser("D");
    const observationD = await observeTarget();
    const eventsBeforeD = (await state("target")).events.length;
    const pendingD = call("desktop_press_key", {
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
    const pendingE = call("desktop_press_key", {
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
    check(
      "pointer abort came from the lease input guard",
      abortE.error?.code === "user_input_during_lease",
      abortE.error?.code,
    );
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
    const busy = await call("desktop_press_key", {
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
      call("desktop_record", args);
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
    for (const engine of ["recording_output", "asset_writer"]) {
      const started = await record({
        action: "start",
        app: String(pids.target),
        engine,
        directory: recordings,
        fps: 15,
      });
      const recording = started.data.recording as Recording | undefined;
      check(
        `${engine}: recording started`,
        started.ok && recording?.state === "recording",
        started.error ?? recording,
      );
      await Bun.sleep(2500);
      const status = await record({ action: "status" });
      const live = (status.data.recordings as Recording[] | undefined)?.find(
        (row) => row.recordingId === recording?.recordingId,
      );
      check(
        `${engine}: status shows the live recording`,
        live?.state === "recording",
        live,
      );
      await Bun.sleep(2500);
      const stopped = await record({
        action: "stop",
        recordingId: recording?.recordingId,
      });
      const media = verifyFile(
        engine,
        stopped.data.recording as Recording | undefined,
        [4.5, 6.5],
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
      (row) => row?.state !== "recording",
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
    // Per-app Stop from the menu-bar item, pressed through Accessibility like a user.
    const appStop = await record({
      action: "start",
      app: String(pids.target),
      directory: recordings,
    });
    const appStopId = (appStop.data.recording as Recording | undefined)
      ?.recordingId;
    await Bun.sleep(1500);
    const workerPid = Number((await permissions()).pid);
    const menu = spawnSync(
      menuHelper,
      [
        "menu",
        String(workerPid),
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
            (await record({ action: "status" })).data.recordings as Recording[]
          ).find((row) => row.recordingId === appStopId),
        (row) => row?.state !== "recording",
        "per-app stop",
        6000,
      ).catch(() => undefined);
      check(
        "per-app Stop stops the recording",
        appStopDone?.stopReason === "app_stopped_by_user",
        appStopDone,
      );
      verifyFile("per-app Stop", appStopDone, [1.0, 4.0]);
    }
    await call("turn_ended");
    // Worker exit: SIGTERM to the isolated daemon finalizes the file before exiting.
    const exiting = await record({
      action: "start",
      app: String(pids.target),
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
    // Operator Stop (a fresh daemon starts on the next call).
    const operator = await record({
      action: "start",
      app: String(pids.target),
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
    const stopAll = JSON.parse(
      spawnSync(
        menuHelper,
        ["menu", String(freshPid), "Stop all computer use"],
        { encoding: "utf8" },
      ).stdout || "{}",
    );
    if (stopAll.ok !== true)
      blocked("operator Stop stops the recording", stopAll);
    else {
      const operatorDone = await until(
        async () =>
          (
            (await record({ action: "status" })).data.recordings as Recording[]
          ).find((row) => row.recordingId === operatorId),
        (row) => row?.state !== "recording",
        "operator stop",
        6000,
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
  await call("turn_ended").catch(() => {});
  const now = await permissions().catch(() => ({ frontmostPid: 0 }));
  if (
    originalFrontmost &&
    [pids.user, pids.target].includes(Number(now.frontmostPid))
  )
    await call("desktop_activate_app", {
      app: String(originalFrontmost),
    }).catch(() => {});
  for (const role of roles) {
    const pid = pids[role];
    if (pid && workerCommand(pid).includes(apps[role]))
      process.kill(pid, "SIGTERM");
  }
  if (originalClipboard)
    clipboard("write", originalClipboard as Record<string, unknown>);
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
