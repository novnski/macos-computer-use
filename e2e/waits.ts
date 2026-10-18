// Event-driven waits E2E: drives the real MCP server and a private signed worker daemon against
// an own fixture (e2e/WaitsFixture.swift) that changes UI on command and records change times.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/waits.ts
// Flags: --skip-visual skips ScreenCaptureKit cases (recorded as skipped, never as passed).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/waits-${Date.now()}`);
await mkdir(dir, { recursive: true });
const skipVisual = process.argv.includes("--skip-visual");
// Steps that take focus or open the status menu run only on request (the user may be working).
const foreground = foregroundTests;
const userFront = frontmostApp();
// --only=<text> runs only matching cases (for iteration); the outcome is then "partial".
const only = process.argv.find((item) => item.startsWith("--only="))?.slice(7);
// A private daemon (own socket and launch lock) keeps this suite off the shared worker.
const env = {
  ...process.env,
  // One stable staged path keeps a single Screen Recording approval (e2e/test-worker.ts).
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;

// biome-ignore lint/suspicious/noExplicitAny: wait results are dynamic JSON read by assertions.
type Json = any;
type Result = {
  ok: boolean;
  data: Record<string, Json>;
  error?: { code: string; message: string; details?: Record<string, Json> };
  ms: number;
  text?: string;
};
type CaseRecord = {
  name: string;
  status: "passed" | "failed" | "blocked" | "skipped";
  ms: number;
  details?: Record<string, unknown>;
  error?: string;
};
const cases: CaseRecord[] = [];
const latencies: Record<string, unknown>[] = [];

// Fixture bundles: one binary, two bundle identities.
const fixtureRoot = resolve(root, "build/waits-fixture");
const binary = resolve(fixtureRoot, "waits-fixture");
await mkdir(fixtureRoot, { recursive: true });
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/WaitsFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "pipe" },
);
const bundles: Record<string, string> = {};
for (const [file, bundleId, name] of [
  [
    "WaitsFixture",
    "dev.novnski.macos-computer-use.fixture.waits",
    "Waits Fixture",
  ],
  [
    "WaitsHelper",
    "dev.novnski.macos-computer-use.fixture.waits.helper",
    "Waits Helper",
  ],
] as const) {
  const contents = resolve(fixtureRoot, `${file}.app/Contents`);
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>waits-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  execFileSync("cp", [binary, resolve(contents, "MacOS/waits-fixture")]);
  bundles[file] = resolve(fixtureRoot, `${file}.app`);
}
const helperBundle = "dev.novnski.macos-computer-use.fixture.waits.helper";
const menuTool = resolve(dir, "menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuTool], {
  cwd: root,
  stdio: "pipe",
});

/** Presses the private worker's status menu through Accessibility, as the operator would. */
function pressMenu(...titles: string[]): {
  ok: boolean;
  [key: string]: unknown;
} {
  const result = spawnSync(menuTool, ["menu", String(workerPid), ...titles], {
    encoding: "utf8",
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { ok: false, stdout: result.stdout, stderr: result.stderr };
  }
}

async function connect(name: string) {
  const client = new Client({ name, version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env,
  });
  await client.connect(transport);
  return client;
}
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  options: { signal?: AbortSignal } = {},
): Promise<Result> {
  const started = Date.now();
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 180000, signal: options.signal },
  );
  const structured = result.structuredContent as
    | { ok: boolean; data?: Record<string, Json>; error?: Result["error"] }
    | undefined;
  const text = (result.content as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  return {
    ok: structured?.ok ?? !result.isError,
    data: structured?.data ?? {},
    error:
      structured?.error ??
      (result.isError ? { code: "tool_error", message: text } : undefined),
    ms: Date.now() - started,
    text,
  };
}

let sequence = 0;
async function command(state: string, ...parts: (string | number)[]) {
  const temporary = resolve(dir, `tmp-${++sequence}`);
  await writeFile(temporary, parts.join("\t"));
  await rename(temporary, `${state}.cmd.${sequence}`);
}
type FixtureState = {
  pid: number;
  active: boolean;
  events: { name: string; at: number; [key: string]: unknown }[];
};
const readState = async (state: string): Promise<FixtureState> =>
  JSON.parse(await readFile(state, "utf8"));
async function event(state: string, name: string, after: number) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const found = (await readState(state).catch(() => undefined))?.events.find(
      (item) => item.name === name && item.at >= after - 5,
    );
    if (found) return found;
    await Bun.sleep(25);
  }
  throw new Error(`fixture event ${name} not recorded`);
}
async function launchFixture(state: string) {
  execFileSync("open", ["-g", "-n", bundles.WaitsFixture, "--args", state]);
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const current = await readState(state).catch(() => undefined);
    if (current?.pid) return current.pid;
    await Bun.sleep(50);
  }
  throw new Error("fixture did not start");
}
async function run(
  name: string,
  body: () => Promise<Record<string, unknown> | undefined>,
) {
  const started = Date.now();
  if (only && !name.includes(only)) {
    cases.push({ name, status: "skipped", ms: 0 });
    return;
  }
  try {
    const details = await body();
    if (details?.skipped) {
      cases.push({
        name,
        status: "skipped",
        ms: Date.now() - started,
        details,
      });
      console.log(`SKIPPED ${name}: ${details.skipped}`);
      return;
    }
    if (details?.blocked) {
      cases.push({
        name,
        status: "blocked",
        ms: Date.now() - started,
        details,
      });
      console.log(`BLOCKED ${name}: ${details.blocked}`);
      return;
    }
    await resourcesClear(name);
    cases.push({ name, status: "passed", ms: Date.now() - started, details });
    console.log(`ok ${name}`);
  } catch (error) {
    cases.push({
      name,
      status: "failed",
      ms: Date.now() - started,
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    console.log(
      `FAILED ${name}: ${error instanceof Error ? error.message : error}`,
    );
  }
}

let main!: Client;
let watcher!: Client;
/** Until the worker's own count of active waits (any session) passes `until`, 5 s at most. */
async function activeWaits(until: (active: number) => boolean) {
  const end = Date.now() + 5000;
  for (;;) {
    const waits = (await call(watcher, "macos_feedback")).data.waits;
    if (until(Number(waits?.active ?? 0)) || Date.now() > end) return;
    await Bun.sleep(50);
  }
}
/** Before a case starts its wait: an earlier case's wait can deregister up to 3 s after its reply
 * (MCP cancellation), and each case counts exactly its own. */
const waitsIdle = () => activeWaits((active) => active === 0);
/** The wait just started is listed, instead of a pause. */
const waitRegistered = () => activeWaits((active) => active >= 1);
const resourceKeys = [
  "axObservers",
  "axRegistrations",
  "workspaceObservers",
  "screenStreams",
  "fileSources",
];
const clearChecks: Record<string, unknown>[] = [];
async function resourcesClear(label: string) {
  const started = Date.now();
  let waits: Record<string, number> = {};
  for (let i = 0; i < 100; i++) {
    const feedback = await call(watcher ?? main, "macos_feedback");
    waits = feedback.data.waits as Record<string, number>;
    if (waits.active === 0 && resourceKeys.every((key) => waits[key] === 0)) {
      clearChecks.push({ label, afterMs: Date.now() - started, waits });
      return waits;
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `wait resources not released after ${label}: ${JSON.stringify(waits)}`,
  );
}

const state = resolve(dir, "fixture.json");
const companionState = resolve(dir, "companion.json");
let pid = 0;
let workerPid = 0;
const pids: number[] = [];

/** Issues a delayed fixture change, waits, and records native and client-side latency. */
async function timed(
  label: string,
  change: (string | number)[],
  eventName: string,
  args: Record<string, unknown>,
  client = main,
) {
  const before = Date.now();
  await command(state, ...change);
  const result = await call(client, "macos_wait", args);
  const returned = Date.now();
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result.data));
  const changed = await event(state, eventName, before);
  const nativeMs = Number(result.data.matchedAtEpochMs) - changed.at;
  const clientMs = returned - changed.at;
  // A match before the change would be a false positive. The fixture stamps the time right after
  // making the change, so file/workspace events may be seen a few ms before that stamp.
  assert.ok(
    nativeMs >= -25,
    `matched ${nativeMs} ms before the fixture change`,
  );
  const row = {
    label,
    trigger: result.data.trigger,
    nativeLatencyMs: Math.round(nativeMs),
    clientLatencyMs: Math.round(clientMs),
    elapsedMs: result.data.elapsedMs,
    events: result.data.events,
  };
  latencies.push(row);
  return { result, changed, row };
}
const target = () => String(pid);
const condition = (value: Record<string, unknown>) => [value];

let outcome = "failed";
try {
  main = await connect("waits-e2e");
  watcher = await connect("waits-e2e-watch");
  const tools = await main.listTools();
  const permissions = await call(main, "macos_permissions");
  workerPid = Number(permissions.data.pid);
  cases.push({
    name: "worker and permissions",
    status: permissions.data.accessibility ? "passed" : "blocked",
    ms: permissions.ms,
    details: {
      buildId: permissions.data.buildId,
      bundlePath: permissions.data.bundlePath,
      accessibility: permissions.data.accessibility,
      screenRecording: permissions.data.screenRecording,
      screenCapture: permissions.data.screenCapture,
      frontmostPid: permissions.data.frontmostPid,
    },
  });
  if (!permissions.data.accessibility)
    throw new Error(
      "Accessibility is not granted to the worker; native wait verification is blocked",
    );
  pid = await launchFixture(state);
  pids.push(pid);
  await Bun.sleep(400);

  await run("tool discovery", async () => {
    const tool = tools.tools.find((item) => item.name === "macos_wait");
    assert.ok(tool, "macos_wait missing");
    assert.equal(tool.annotations?.readOnlyHint, true);
    return { toolCount: tools.tools.length };
  });

  await run("invalid inputs are refused before waiting", async () => {
    const refusals: Record<string, string> = {};
    const expect = async (
      label: string,
      args: Record<string, unknown>,
      code: string,
    ) => {
      const result = await call(main, "macos_wait", args);
      assert.equal(result.ok, false, label);
      assert.equal(
        result.error?.code,
        code,
        `${label}: ${JSON.stringify(result.error)}`,
      );
      refusals[label] = result.error?.message ?? "";
    };
    await expect(
      "relative file path",
      {
        conditions: condition({
          kind: "file",
          path: "relative.txt",
          state: "exists",
        }),
      },
      "invalid_condition",
    );
    await expect(
      "element without app",
      {
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { title: "Ready" },
        }),
      },
      "invalid_condition",
    );
    await expect(
      "valueChanged without starting element",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "valueChanged",
          match: { identifier: "waits.missing" },
        }),
      },
      "invalid_condition",
    );
    await expect(
      "sheet closed with no sheet open",
      {
        app: target(),
        conditions: condition({
          kind: "window",
          event: "closed",
          type: "sheet",
        }),
      },
      "invalid_condition",
    );
    await expect(
      "launched without bundleId",
      { conditions: condition({ kind: "app", event: "launched" }) },
      "invalid_condition",
    );
    await expect(
      "missing app",
      {
        app: "dev.novnski.macos-computer-use.fixture.waits.absent",
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { title: "x" },
        }),
      },
      "app_not_running",
    );
    // Refusals name the field (round 2, d2b53cf2).
    assert.match(
      refusals["launched without bundleId"],
      /conditions\[0\]\.bundleId is required/,
    );
    assert.match(refusals["element without app"], /pass app/);
    const zod = await call(main, "macos_wait", { conditions: [] });
    assert.equal(zod.ok, false);
    refusals["empty conditions (schema)"] =
      zod.error?.message.slice(0, 200) ?? "";
    return { refusals };
  });

  await run("condition already true returns immediately", async () => {
    const result = await call(main, "macos_wait", {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Proceed" },
      }),
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.data.trigger, "initial");
    assert.ok(result.data.elapsedMs < 1500, String(result.data.elapsedMs));
    assert.ok(result.data.observation?.observationId, "fresh observation");
    return { elapsedMs: result.data.elapsedMs, clientMs: result.ms };
  });

  let readyObservation = "";
  let readyElement = "";
  await run("element appears (button added)", async () => {
    const { result, row } = await timed(
      "element appears",
      ["add_button", 700],
      "add_button",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { role: "AXButton", title: "Ready" },
        }),
      },
    );
    assert.deepEqual(result.data.matchedConditions, [0]);
    const observation = result.data.observation as {
      observationId: string;
      elements: { elementId: string; role: string; title: string }[];
    };
    readyObservation = observation.observationId;
    readyElement =
      observation.elements.find(
        (item) => item.role === "AXButton" && item.title === "Ready",
      )?.elementId ?? "";
    assert.ok(readyElement, "Ready button in the returned observation");
    return row;
  });

  await run("returned observation is valid for the next action", async () => {
    const before = Date.now();
    const click = await call(main, "macos_click", {
      observationId: readyObservation,
      elementId: readyElement,
    });
    assert.equal(click.ok, true, JSON.stringify(click.error));
    const pressed = await event(state, "ready_pressed", before);
    const reuse = await call(main, "macos_click", {
      observationId: readyObservation,
      elementId: readyElement,
    });
    assert.equal(reuse.error?.code, "stale_observation");
    return { pressedAt: pressed.at, consumedAfterUse: reuse.error?.code };
  });

  await run("element becomes enabled", async () => {
    const { row, result } = await timed(
      "element enabled",
      ["enable_button", 700],
      "enable_button",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "enabled",
          match: { identifier: "waits.proceed" },
        }),
      },
    );
    assert.equal(
      (result.data.conditions[0].detail.element as { enabled: boolean })
        .enabled,
      true,
    );
    return row;
  });

  await run("element value changes", async () => {
    const { row, result } = await timed(
      "element valueChanged",
      ["set_label", "Status: done", 700],
      "set_label",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "valueChanged",
          match: { identifier: "waits.status" },
        }),
      },
    );
    assert.equal(
      result.data.conditions[0].detail.element.value,
      "Status: done",
    );
    assert.equal(
      result.data.conditions[0].detail.baselineValue,
      "Status: idle",
    );
    return row;
  });

  await run("element disappears (button removed)", async () => {
    const { row } = await timed(
      "element disappears",
      ["remove_button", 700],
      "remove_button",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "disappears",
          match: { role: "AXButton", title: "Ready" },
        }),
      },
    );
    return row;
  });

  await run("focused element changes", async () => {
    const { row, result } = await timed(
      "focusChanged",
      ["focus_field", "second", 700],
      "focus_field",
      {
        app: target(),
        conditions: condition({
          kind: "focusChanged",
          match: { identifier: "waits.focus-target" },
        }),
      },
    );
    return { ...row, focused: result.data.conditions[0].detail.element };
  });

  await run("element becomes focused", async () => {
    const { row } = await timed(
      "element focused",
      ["focus_field", "first", 700],
      "focus_field",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "focused",
          match: { identifier: "waits.field" },
        }),
      },
    );
    return row;
  });

  await run("window created and closed", async () => {
    const created = await timed(
      "window created",
      ["open_window", 700],
      "open_window",
      {
        app: target(),
        conditions: condition({
          kind: "window",
          event: "created",
          type: "window",
          title: "Waits Secondary",
        }),
      },
    );
    const closed = await timed(
      "window closed",
      ["close_window", 700],
      "close_window",
      {
        app: target(),
        conditions: condition({
          kind: "window",
          event: "closed",
          title: "Waits Secondary",
        }),
      },
    );
    return { created: created.row, closed: closed.row };
  });

  await run("sheet created and closed", async () => {
    const created = await timed(
      "sheet created",
      ["open_sheet", 700],
      "open_sheet",
      {
        app: target(),
        conditions: condition({
          kind: "window",
          event: "created",
          type: "sheet",
        }),
      },
    );
    assert.equal(
      created.result.data.conditions[0].detail.surface.type,
      "sheet",
    );
    const closed = await timed(
      "sheet closed",
      ["close_sheet", 700],
      "close_sheet",
      {
        app: target(),
        conditions: condition({
          kind: "window",
          event: "closed",
          type: "sheet",
        }),
      },
    );
    return { created: created.row, closed: closed.row };
  });

  await run("app launched and terminated", async () => {
    const launched = await timed(
      "app launched",
      ["launch_helper", bundles.WaitsHelper, 700],
      "helper_launch_requested",
      {
        conditions: condition({
          kind: "app",
          event: "launched",
          bundleId: helperBundle,
        }),
      },
    );
    const helperPid = Number(launched.result.data.conditions[0].detail.pid);
    assert.ok(helperPid > 0);
    pids.push(helperPid);
    const terminated = await timed(
      "app terminated",
      ["quit_helper", 700],
      "helper_quit_requested",
      {
        conditions: condition({
          kind: "app",
          event: "terminated",
          bundleId: helperBundle,
        }),
      },
    );
    return { launched: launched.row, terminated: terminated.row, helperPid };
  });

  await run("file exists and size stable", async () => {
    const created = resolve(dir, "created.txt");
    const exists = await timed(
      "file exists",
      ["create_file", created, 700],
      "create_file",
      {
        conditions: condition({ kind: "file", path: created, state: "exists" }),
      },
    );
    const growing = resolve(dir, "growing.bin");
    const before = Date.now();
    await command(state, "write_file", growing, 6, 250, 300);
    const result = await call(main, "macos_wait", {
      conditions: condition({
        kind: "file",
        path: growing,
        state: "stable",
        stableMs: 600,
      }),
      timeoutMs: 15000,
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    const last = await event(state, "file_last", before);
    const lateBy = Number(result.data.matchedAtEpochMs) - (last.at + 600);
    assert.ok(lateBy >= -60, `stable reported ${-lateBy} ms early`);
    const row = {
      label: "file stable",
      trigger: result.data.trigger,
      nativeLatencyMs: Math.round(lateBy),
      clientLatencyMs: Date.now() - (last.at + 600),
      note: "measured from last write + stableMs",
      events: result.data.events,
    };
    latencies.push(row);
    assert.equal(result.data.conditions[0].detail.size, 6 * 4096);
    return { exists: exists.row, stable: row };
  });

  // docs/features/protocol.md, items 1–4: progress only when asked, nothing in the first second,
  // then at most one per second, strictly increasing, total = the wait's timeout in seconds.
  await run("progress notifications during a long wait", async () => {
    const path = resolve(dir, "progress.txt");
    type Note = {
      at: number;
      progress: number;
      total?: number;
      message?: string;
    };
    const notes: Note[] = [];
    const started = Date.now();
    const writer = setTimeout(() => void writeFile(path, "ready"), 3500);
    const result = await main.callTool(
      {
        name: "macos_wait",
        arguments: {
          conditions: condition({ kind: "file", path, state: "exists" }),
          timeoutMs: 10000,
        },
      },
      {
        timeout: 60000,
        onprogress: (value) =>
          notes.push({ at: Date.now() - started, ...value }),
      },
    );
    clearTimeout(writer);
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.ok(
      notes.length >= 2 && notes.length <= 5,
      `${notes.length} notifications in 3.5 s`,
    );
    assert.ok((notes[0]?.at ?? 0) >= 900, `first after ${notes[0]?.at} ms`);
    for (const [index, note] of notes.entries()) {
      assert.equal(note.total, 10, "total is the timeout in seconds");
      assert.match(note.message ?? "", /^macos_wait: /);
      if (index > 0) {
        const previous = notes[index - 1] as Note;
        assert.ok(note.progress > previous.progress, "progress increases");
        assert.ok(
          note.at - previous.at >= 800,
          `gap ${note.at - previous.at} ms`,
        );
      }
    }
    const quick: unknown[] = [];
    const immediate = await main.callTool(
      {
        name: "macos_wait",
        arguments: {
          conditions: condition({ kind: "file", path, state: "exists" }),
          timeoutMs: 5000,
        },
      },
      { timeout: 60000, onprogress: (value) => quick.push(value) },
    );
    assert.ok(!immediate.isError);
    assert.equal(quick.length, 0, "a call under one second sends none");
    return { notes, quick: quick.length };
  });

  await run("combined all and any", async () => {
    const path = resolve(dir, "combined.txt");
    const before = Date.now();
    await command(state, "add_button", 400);
    await command(state, "create_file", path, 1300);
    const all = await call(main, "macos_wait", {
      app: target(),
      mode: "all",
      conditions: [
        { kind: "element", state: "appears", match: { title: "Ready" } },
        { kind: "file", path, state: "exists" },
      ],
    });
    assert.equal(all.ok, true, JSON.stringify(all.error));
    assert.deepEqual(all.data.matchedConditions, [0, 1]);
    const fileAt = (await event(state, "create_file", before)).at;
    const buttonAt = (await event(state, "add_button", before)).at;
    assert.ok(Number(all.data.matchedAtEpochMs) >= fileAt - 2);
    const anyPath = resolve(dir, "any.txt");
    await command(state, "create_file", anyPath, 600);
    const any = await call(main, "macos_wait", {
      app: target(),
      mode: "any",
      observe: false,
      conditions: [
        { kind: "element", state: "appears", match: { title: "Never shown" } },
        { kind: "file", path: anyPath, state: "exists" },
      ],
    });
    assert.equal(any.ok, true, JSON.stringify(any.error));
    assert.deepEqual(any.data.matchedConditions, [1]);
    assert.equal(any.data.observation, undefined);
    await command(state, "remove_button", 0);
    return {
      allElapsedMs: all.data.elapsedMs,
      buttonAfterMs: buttonAt - before,
      fileAfterMs: fileAt - before,
      anyElapsedMs: any.data.elapsedMs,
    };
  });

  await run("timeout is explicit and bounded", async () => {
    const result = await call(main, "macos_wait", {
      app: target(),
      timeoutMs: 800,
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Never shown" },
      }),
    });
    assert.equal(result.error?.code, "wait_timeout");
    assert.equal(result.error?.details?.conditions?.[0]?.holds, false);
    assert.equal(result.error?.details?.conditions?.[0]?.detail?.matches, 0);
    assert.ok(result.ms >= 780 && result.ms < 3000, String(result.ms));
    return { clientMs: result.ms, message: result.error?.message };
  });

  await run("app not responding (AX messaging timeout)", async () => {
    const { row, result } = await timed(
      "notResponding",
      ["hang", 2500, 600],
      "hang_start",
      {
        app: target(),
        timeoutMs: 8000,
        conditions: condition({
          kind: "app",
          event: "notResponding",
          thresholdMs: 800,
        }),
      },
    );
    assert.equal(result.data.observationSkipped, "app_not_responding");
    await event(state, "hang_end", Date.now() - 10000);
    await Bun.sleep(300);
    return row;
  });

  await run("visual settle after animation", async () => {
    if (skipVisual) return { blocked: "skipped by --skip-visual" };
    const before = Date.now();
    await command(state, "animate", 2000, 300);
    const result = await call(main, "macos_wait", {
      app: target(),
      timeoutMs: 12000,
      conditions: condition({ kind: "visualSettle", quietMs: 400 }),
    });
    if (
      [
        "screen_recording_consent_required",
        "screen_recording_permission_required",
      ].includes(result.error?.code ?? "")
    )
      return { blocked: result.error?.code, message: result.error?.message };
    assert.equal(result.ok, true, JSON.stringify(result.error));
    const end = await event(state, "animate_end", before);
    const start = await event(state, "animate_start", before);
    const detail = result.data.conditions[0].detail;
    const lateBy = Number(result.data.matchedAtEpochMs) - (end.at + 400);
    assert.ok(
      lateBy >= -80,
      `settled ${-lateBy} ms before animation end + quiet`,
    );
    assert.ok(detail.changeFrames >= 10, JSON.stringify(detail));
    const row = {
      label: "visual settle",
      trigger: result.data.trigger,
      nativeLatencyMs: Math.round(lateBy),
      clientLatencyMs: Date.now() - (end.at + 400),
      note: "measured from animation end + quietMs",
      animationMs: end.at - start.at,
      detail,
    };
    latencies.push(row);
    await command(state, "animate", 3000, 100);
    const busy = await call(main, "macos_wait", {
      app: target(),
      timeoutMs: 1500,
      conditions: condition({ kind: "visualSettle", quietMs: 500 }),
    });
    assert.equal(
      busy.error?.code,
      "wait_timeout",
      JSON.stringify(busy.error ?? busy.data),
    );
    await event(state, "animate_end", Date.now() - 1000);
    return { settle: row, whileAnimating: busy.error?.code };
  });

  await run("cua app.waitFor and cua.waitFor through js", async () => {
    const path = resolve(dir, "js.txt");
    await command(state, "set_label", "Status: js", 1500);
    await command(state, "create_file", path, 2300);
    const code = `const app = await cua.getApp(${JSON.stringify(target())});
const element = await app.waitFor({kind:"element", state:"valueChanged", match:{identifier:"waits.status"}}, {timeoutMs: 8000, emit: false});
const file = await cua.waitFor({kind:"file", path:${JSON.stringify(path)}, state:"exists"}, {timeoutMs: 8000, emit: false});
let timeout;
try { await app.waitFor({kind:"element", state:"appears", match:{title:"Never shown"}}, {timeoutMs: 500, emit: false}); } catch (error) { timeout = String(error).slice(0, 120); }
nodeRepl.write(JSON.stringify({element: {matched: element.matched, trigger: element.trigger, observationId: element.observationId, value: element.conditions[0].detail.element.value}, file: {matched: file.matched, conditions: file.matchedConditions}, timeout}));`;
    const result = await main.callTool(
      { name: "js", arguments: { code, timeout_ms: 30000 } },
      { timeout: 60000 },
    );
    const texts = (result.content as { type: string; text?: string }[]).map(
      (item) => item.text ?? "",
    );
    assert.equal(result.isError ?? false, false, texts.join("\n").slice(-2000));
    const written = texts.find((item) =>
      item.trimStart().startsWith('{"element"'),
    );
    assert.ok(written, texts.join("\n").slice(-2000));
    const json = JSON.parse(written);
    assert.equal(json.element.matched, true);
    assert.equal(json.element.value, "Status: js");
    assert.ok(json.element.observationId);
    assert.deepEqual(json.file.conditions, [0]);
    assert.match(json.timeout, /wait_timeout/);
    return json;
  });

  await run("background target while another app is frontmost", async () => {
    // Activation is foreground-only: by default the frontmost app is whatever the user has in
    // front, untouched; MACOS_COMPUTER_USE_E2E_FOREGROUND=1 puts a companion fixture in front instead.
    let companion = 0;
    if (foreground) {
      companion = await launchFixture(companionState);
      pids.push(companion);
      const activated = await call(main, "macos_activate_app", {
        app: String(companion),
      });
      assert.equal(activated.ok, true, JSON.stringify(activated.error));
      await Bun.sleep(300);
    }
    const frontmost = Number(
      (await call(main, "macos_permissions")).data.frontmostPid,
    );
    assert.notEqual(frontmost, pid, "the target must be in the background");
    if (foreground) assert.equal(frontmost, companion);
    const { row } = await timed(
      "background valueChanged",
      ["set_label", "Status: background", 700],
      "set_label",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "valueChanged",
          match: { identifier: "waits.status" },
        }),
      },
    );
    const appears = await timed(
      "background appears",
      ["add_button", 700],
      "add_button",
      {
        app: target(),
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { title: "Ready" },
        }),
      },
    );
    const after = Number(
      (await call(main, "macos_permissions")).data.frontmostPid,
    );
    const targetState = await readState(state);
    assert.notEqual(after, pid, "the wait must not raise the target");
    assert.equal(targetState.active, false, "target stayed in the background");
    await command(state, "remove_button", 0);
    if (foreground) await command(companionState, "quit", 0);
    return {
      valueChanged: row,
      appears: appears.row,
      frontmost: foreground
        ? "companion fixture"
        : "user app, not activated by the test",
      frontmostPid: frontmost,
      frontmostAfter: after,
    };
  });

  /** The Ready button (added if needed) in a fresh observation from `main`. */
  async function observeReady(client = main) {
    const observed = await call(client, "macos_observe", { app: target() });
    assert.equal(observed.ok, true, JSON.stringify(observed.error));
    const ready = (
      observed.data.elements as { elementId: string; title: string }[]
    ).find((item) => item.title === "Ready");
    assert.ok(ready, "Ready button observed");
    return {
      observationId: String(observed.data.observationId),
      elementId: ready.elementId,
    };
  }

  // docs/features/waits.md items 30-39: other requests of the same session during its wait.
  await run(
    "a click from the same client is answered during its wait",
    async () => {
      const added = Date.now();
      await command(state, "add_button", 0);
      await event(state, "add_button", added);
      const probes: Record<string, unknown>[] = [];
      try {
        for (let iteration = 0; iteration < 3; iteration++) {
          const ready = await observeReady();
          const started = Date.now();
          const waiting = call(main, "macos_wait", {
            app: target(),
            timeoutMs: 3000,
            observe: false,
            conditions: condition({
              kind: "element",
              state: "valueChanged",
              match: { identifier: "waits.presses" },
            }),
          });
          await Bun.sleep(200);
          const clickSent = Date.now();
          const click = await call(main, "macos_click", ready);
          const clickReplyMs = Date.now() - clickSent;
          const wait = await waiting;
          const waitMs = Date.now() - started;
          const pressed = await event(state, "ready_pressed", clickSent);
          probes.push({
            clickSentMs: clickSent - started,
            clickReplyMs,
            clickOk: click.ok,
            waitMs,
            waitOk: wait.ok,
            waitError: wait.error?.code,
            trigger: wait.data.trigger,
            matchAfterPressMs: wait.ok
              ? Number(wait.data.matchedAtEpochMs) - pressed.at
              : undefined,
          });
        }
        latencies.push({ label: "click during a wait", probes });
        for (const probe of probes) {
          assert.equal(probe.clickOk, true, JSON.stringify(probe));
          // A click alone takes ~0.3 s here; before the fix it was answered after the 3 s wait.
          assert.ok(Number(probe.clickReplyMs) < 2000, JSON.stringify(probe));
          assert.equal(probe.waitOk, true, JSON.stringify(probe));
          assert.ok(Number(probe.waitMs) < 2500, JSON.stringify(probe));
        }
        return { probes };
      } finally {
        await command(state, "remove_button", 0);
      }
    },
  );

  await run("actions stay serialized and exclusive during a wait", async () => {
    const added = Date.now();
    await command(state, "add_button", 0);
    await event(state, "add_button", added);
    try {
      const forBatch = await observeReady();
      const forOther = await observeReady(watcher);
      const waiting = call(main, "macos_wait", {
        app: target(),
        timeoutMs: 4000,
        observe: false,
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { title: "Never shown" },
        }),
      });
      await Bun.sleep(200);
      // A batch holds the cross-process action lock for its whole wait step.
      const batchStarted = Date.now();
      const batch = call(main, "macos_batch", {
        app: target(),
        observationId: forBatch.observationId,
        steps: [{ type: "wait", ms: 1500 }],
      });
      await Bun.sleep(400);
      // Another client's action is refused while it runs, as before.
      const other = await call(watcher, "macos_click", forOther);
      // The same client's next request queues behind its batch, not behind its wait.
      const queuedSent = Date.now();
      const queued = await call(main, "macos_feedback");
      const queuedReplyMs = Date.now() - queuedSent;
      const batchResult = await batch;
      const batchMs = Date.now() - batchStarted;
      const wait = await waiting;
      assert.equal(other.error?.code, "action_busy", JSON.stringify(other));
      assert.equal(queued.ok, true, JSON.stringify(queued.error));
      assert.ok(queuedReplyMs >= 700, `queued reply after ${queuedReplyMs} ms`);
      assert.equal(batchResult.ok, true, JSON.stringify(batchResult.error));
      assert.ok(batchMs < 3000, `batch took ${batchMs} ms`);
      assert.equal(
        wait.error?.code,
        "wait_timeout",
        JSON.stringify(wait.error),
      );
      return {
        otherClient: other.error?.code,
        queuedReplyMs,
        batchMs,
        waitMs: wait.ms,
        waitsDuringQueued: queued.data.waits,
      };
    } finally {
      await command(state, "remove_button", 0);
    }
  });

  // Reads during a wait use a separate client, so they stay independent of the waiting session.
  const cancelledTotal = async () =>
    Number(
      (await call(watcher, "macos_feedback")).data.waits.totals.cancelled ?? 0,
    );

  await run("turn_ended cancels an in-flight wait", async () => {
    const before = await cancelledTotal();
    await waitsIdle();
    const pending = call(main, "macos_wait", {
      app: target(),
      timeoutMs: 20000,
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Never shown" },
      }),
    });
    await waitRegistered();
    const during = (await call(watcher, "macos_feedback")).data.waits;
    assert.equal(during.sessionActive, 0, "watcher session has no wait");
    assert.equal(during.active, 1, JSON.stringify(during));
    const endedAt = Date.now();
    const ended = await call(main, "turn_ended");
    const result = await pending;
    assert.equal(ended.ok, true, JSON.stringify(ended.error));
    assert.equal(
      result.error?.code,
      "wait_cancelled",
      JSON.stringify(result.error),
    );
    assert.ok(result.ms < 4000, String(result.ms));
    assert.equal(
      await cancelledTotal(),
      before + 1,
      "native wait counted as cancelled",
    );
    return {
      waitMs: result.ms,
      turnEndedMs: ended.ms,
      cancelToReplyMs: Date.now() - endedAt,
      during,
    };
  });

  await run("MCP request cancellation ends the wait", async () => {
    const before = await cancelledTotal();
    const controller = new AbortController();
    await waitsIdle();
    const pending = call(
      main,
      "macos_wait",
      {
        app: target(),
        timeoutMs: 20000,
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { title: "Never shown" },
        }),
      },
      { signal: controller.signal },
    ).then(
      (value) => ({ resolved: value }),
      (error) => ({ rejected: String(error) }),
    );
    await waitRegistered();
    const during = (await call(watcher, "macos_feedback")).data.waits;
    assert.equal(during.active, 1, JSON.stringify(during));
    const abortedAt = Date.now();
    controller.abort();
    const outcome = await pending;
    assert.ok("rejected" in outcome, JSON.stringify(outcome).slice(0, 300));
    let waits: Record<string, Json> = {};
    while (Date.now() - abortedAt < 4000) {
      waits = (await call(watcher, "macos_feedback")).data.waits;
      if (waits.active === 0) break;
      await Bun.sleep(50);
    }
    const clearedWithinMs = Date.now() - abortedAt;
    assert.equal(waits.active, 0, JSON.stringify(waits));
    assert.ok(clearedWithinMs < 3000, String(clearedWithinMs));
    assert.equal(Number(waits.totals.cancelled ?? 0), before + 1);
    return { outcome, during, clearedWithinMs };
  });

  await run("client disconnect mid-wait releases everything", async () => {
    const other = await connect("waits-e2e-disconnect");
    await waitsIdle();
    const pending = call(other, "macos_wait", {
      app: target(),
      timeoutMs: 30000,
      conditions: [
        { kind: "element", state: "appears", match: { title: "Never shown" } },
        { kind: "file", path: resolve(dir, "never.txt"), state: "exists" },
        { kind: "app", event: "launched", bundleId: helperBundle },
      ],
    }).catch((error) => ({ error: String(error) }));
    await waitRegistered();
    const during = (await call(watcher, "macos_feedback")).data.waits;
    assert.equal(during.active, 1, JSON.stringify(during));
    // The connection's reader, not a watcher per wait, notices the disconnect (item 34).
    assert.ok(
      during.axObservers >= 1 &&
        during.fileSources >= 1 &&
        during.workspaceObservers >= 2,
      JSON.stringify(during),
    );
    const closedAt = Date.now();
    await other.close();
    const cleared = await resourcesClear("client disconnect");
    await pending;
    return {
      during,
      clearedWithinMs: Date.now() - closedAt,
      totals: cleared.totals,
    };
  });

  await run("operator per-app Stop cancels the wait", async () => {
    if (!foreground)
      return {
        skipped:
          "opens the status menu; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
      };
    // End the main session's task first so the Stop applies to the separate client only.
    await call(main, "turn_ended");
    const other = await connect("waits-e2e-stop");
    try {
      await waitsIdle();
      const pending = call(other, "macos_wait", {
        app: target(),
        timeoutMs: 20000,
        conditions: condition({
          kind: "element",
          state: "appears",
          match: { title: "Never shown" },
        }),
      });
      await waitRegistered();
      const pressed = pressMenu("Waits Fixture", "Stop using Waits Fixture");
      if (!pressed.ok) {
        await call(other, "turn_ended");
        await pending;
        return {
          blocked: `status menu could not be pressed: ${JSON.stringify(pressed).slice(0, 300)}`,
        };
      }
      const result = await pending;
      assert.equal(
        result.error?.code,
        "app_stopped_by_user",
        JSON.stringify(result.error ?? result.data),
      );
      await call(other, "turn_ended");
      return { waitMs: result.ms, menu: pressed.pressed };
    } finally {
      await other.close();
    }
  });

  await run("operator Pause cancels the wait", async () => {
    if (!foreground)
      return {
        skipped:
          "opens the status menu; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
      };
    const other = await connect("waits-e2e-pause");
    try {
      // A target app makes the session active, so the status item (and Pause) is shown.
      await waitsIdle();
      const pending = call(other, "macos_wait", {
        app: target(),
        timeoutMs: 20000,
        conditions: [
          {
            kind: "element",
            state: "appears",
            match: { title: "Never shown" },
          },
          { kind: "file", path: resolve(dir, "never.txt"), state: "exists" },
        ],
      });
      await waitRegistered();
      const paused = pressMenu("Pause computer use");
      if (!paused.ok) {
        await call(other, "turn_ended");
        await pending;
        return {
          blocked: `status menu could not be pressed: ${JSON.stringify(paused).slice(0, 300)}`,
        };
      }
      const result = await pending;
      const resumed = pressMenu("Resume computer use");
      // The menu press returns before the worker's main thread applies it.
      let feedback = (await call(main, "macos_feedback")).data;
      for (let i = 0; i < 30 && feedback.paused !== false; i++) {
        await Bun.sleep(100);
        feedback = (await call(main, "macos_feedback")).data;
      }
      assert.equal(
        result.error?.code,
        "operator_paused",
        JSON.stringify(result.error ?? result.data),
      );
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      assert.equal(feedback.paused, false, "Resume took effect");
      return { waitMs: result.ms };
    } finally {
      await other.close();
    }
  });

  // A test app taking the foreground fails; the user switching apps is only reported.
  cases.push({
    name: "user focus kept",
    status: "passed",
    ms: 0,
    details: {
      before: userFront,
      ...assertUserFocusKept(userFront, "waits E2E"),
    },
  });
  const final = await resourcesClear("final");
  cases.push({
    name: "final resource counts",
    status: "passed",
    ms: 0,
    details: final,
  });
  const fixture = await readState(state);
  assert.equal(fixture.active, false);
  outcome = cases.some((item) => item.status === "failed")
    ? "failed"
    : cases.some((item) => item.status === "blocked")
      ? "passed_with_blocked"
      : only
        ? "partial"
        : "passed";
} catch (error) {
  cases.push({
    name: "suite",
    status: "failed",
    ms: 0,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  for (const item of [state, companionState])
    await command(item, "quit", 0).catch(() => {});
  await Bun.sleep(300);
  for (const id of pids) {
    try {
      const commandLine = execFileSync(
        "ps",
        ["-p", String(id), "-o", "command="],
        { encoding: "utf8" },
      );
      if (commandLine.includes(fixtureRoot)) process.kill(id, "SIGTERM");
    } catch {}
  }
  if (main) {
    await call(main, "turn_ended").catch(() => {});
    await main.close().catch(() => {});
    await watcher?.close().catch(() => {});
  }
  // Stop the private daemon (it refuses when tasks are active).
  try {
    const { queryWorker } = await import("../src/native.js");
    await queryWorker("shutdown_if_idle", env.MACOS_COMPUTER_USE_SOCKET_PATH);
  } catch (error) {
    cases.push({
      name: "daemon shutdown",
      status: "failed",
      ms: 0,
      error: String(error),
    });
  }
  const counts = {
    passed: cases.filter((item) => item.status === "passed").length,
    failed: cases.filter((item) => item.status === "failed").length,
    blocked: cases.filter((item) => item.status === "blocked").length,
  };
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        counts,
        evidence:
          "Real MCP server, private signed worker daemon and own AppKit fixture; changes are OS-delivered fixture timers, not physical input",
        latencies,
        clearChecks,
        cases,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ outcome, counts, artifact: resolve(dir, "result.json") }),
  );
  process.exit(outcome === "failed" ? 1 : 0);
}
