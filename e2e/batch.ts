// macos_batch, action effects and expectations E2E (docs/features/batch.md). Drives the real MCP
// server and a private signed worker daemon against an own fixture (e2e/BatchFixture.swift) that
// records what every control received, so delivery is checked independently of the worker. Runs in
// the background only: the user's frontmost app and pointer must not change.
// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/batch.ts
// Flags: --only=<case text> runs matching cases (outcome "partial").
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { gatewayDir, socketPath } from "./socket-dir.js";
import { stageTestWorker, waitForConsentSettled } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/batch-${Date.now()}`);
await mkdir(dir, { recursive: true });
const only = process.argv.find((item) => item.startsWith("--only="))?.slice(7);
const userFront = frontmostApp();
// A private daemon (own socket and launch lock) keeps this suite off the shared worker.
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.
type Json = any;
type Result = {
  ok: boolean;
  data: Json;
  error?: { code: string; message: string; details?: Json };
  images: { data: string; mimeType: string }[];
  ms: number;
  /** Whether the result carried structuredContent; macos_batch answers in content only. */
  structured: boolean;
  /** The text items, joined (macos_screenshot's metadata is its text item). */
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
const timings: Record<string, unknown>[] = [];

// Fixture bundle.
const fixtureRoot = resolve(root, "build/batch-fixture");
await mkdir(fixtureRoot, { recursive: true });
const binary = resolve(fixtureRoot, "batch-fixture");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/BatchFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "pipe" },
);
const bundle = resolve(fixtureRoot, "BatchFixture.app");
const bundleId = "dev.novnski.macos-computer-use.fixture.batch";
await mkdir(resolve(bundle, "Contents/MacOS"), { recursive: true });
await writeFile(
  resolve(bundle, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
);
execFileSync("cp", [binary, resolve(bundle, "Contents/MacOS/batch-fixture")]);
// OS-delivered input from another process (not physical input), as in e2e/intervention.ts.
const injector = resolve(dir, "external-input");
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "pipe",
});
const menuTool = resolve(dir, "menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuTool], {
  cwd: root,
  stdio: "pipe",
});

let client!: Client;
async function connect(name: string) {
  const next = new Client({ name, version: "0.1.0" });
  await next.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env,
    }),
  );
  return next;
}
async function call(
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Result> {
  const started = Date.now();
  let result: Awaited<ReturnType<Client["callTool"]>>;
  try {
    result = await client.callTool(
      { name, arguments: args },
      { timeout: 240000, signal },
    );
  } catch (error) {
    // Schema validation can surface as a protocol error instead of a tool result.
    return {
      ok: false,
      data: {},
      error: { code: "protocol_error", message: String(error) },
      images: [],
      ms: Date.now() - started,
      structured: false,
    };
  }
  const content = result.content as {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }[];
  const structured = result.structuredContent as
    | { ok: boolean; data?: Json; error?: Result["error"] }
    | undefined;
  const text = content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  // Without structuredContent the first text item carries the whole result as JSON.
  let parsed = structured;
  if (!parsed && content[0]?.type === "text") {
    try {
      parsed = JSON.parse(content[0].text ?? "");
    } catch {}
  }
  return {
    ok: parsed?.ok ?? !result.isError,
    data: parsed?.data ?? {},
    error:
      parsed?.error ??
      (result.isError ? { code: "tool_error", message: text } : undefined),
    images: content
      .filter((item) => item.type === "image")
      .map((item) => ({
        data: item.data ?? "",
        mimeType: item.mimeType ?? "",
      })),
    ms: Date.now() - started,
    structured: structured !== undefined,
    text,
  };
}
const ok = (result: Result, label: string) =>
  assert.equal(
    result.ok,
    true,
    `${label}: ${JSON.stringify(result.error ?? result.data).slice(0, 1500)}`,
  );

// Fixture state and commands.
const state = resolve(dir, "fixture.json");
type FixtureState = {
  pid: number;
  active: boolean;
  count: number;
  name: string;
  slider: number;
  canvasDots: number;
  panelOpen: boolean;
  targetPresent: boolean;
  stepSlider: number;
  dialogOpen: boolean;
  events: { name: string; at: number; [key: string]: unknown }[];
};
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(state, "utf8"));
let sequence = 0;
async function command(...parts: string[]) {
  const temporary = resolve(dir, `tmp-${++sequence}`);
  await writeFile(temporary, parts.join("\t"));
  await rename(temporary, `${state}.cmd.${sequence}`);
}
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: T = await read();
  while (Date.now() < end) {
    if (test(last)) return last;
    await Bun.sleep(25);
    last = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(last).slice(0, 800)}`);
}
async function reset() {
  const before = Date.now();
  await command("reset");
  await eventually(
    readState,
    (value) =>
      value.events.some((item) => item.name === "reset" && item.at >= before),
    "fixture reset",
  );
  await Bun.sleep(150);
}
const events = (value: FixtureState, name: string, after = 0) =>
  value.events.filter((item) => item.name === name && item.at >= after);

// Observation helpers.
let pid = 0;
const app = () => String(pid);
/** An observation that authorizes an action: after external input, wait out the quiet period first. */
async function observe(extra: Record<string, unknown> = {}) {
  for (let attempt = 0; ; attempt++) {
    const result = await call("macos_observe", { app: app(), ...extra });
    ok(result, "observe");
    if (!result.data.intervention?.requiresRequery || attempt === 3)
      return result.data;
    await Bun.sleep(
      Number(result.data.intervention.quietRemainingMs ?? 0) + 150,
    );
  }
}
function element(observation: Json, role: string, title?: string): Json {
  const found = observation.elements.find(
    (item: Json) =>
      item.role === role &&
      (title === undefined ||
        item.title === title ||
        item.value === title ||
        item.description === title),
  );
  assert.ok(found, `no ${role} ${title ?? ""} in the observation`);
  return found;
}
const center = (item: Json) => ({
  x: item.bounds.x + item.bounds.width / 2,
  y: item.bounds.y + item.bounds.height / 2,
});
/** A window screenshot's metadata (its text item; the image carries no structured content). */
async function windowShot() {
  // Small enough that the window's screen points lie beyond the image's pixels.
  const shot = await call("macos_screenshot", {
    app: app(),
    maxLongEdge: 400,
  });
  ok(shot, "screenshot");
  return JSON.parse((shot.text ?? "").split("\n")[0]) as {
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  };
}
/** The wait step a cancellation case interrupts: long enough to cancel inside it, short enough
 * that proving the next step never ran costs little. */
const cancelWaitMs = 1500;
/** Past the wait's end, the time an uncancelled next step would need to show: the first step's
 * light effect check and the click itself (batch steps take no settle, docs/features/batch.md). */
const nextStepMs = 1000;
const countLabel = (observation: Json) =>
  observation.elements.find(
    (item: Json) =>
      item.role === "AXStaticText" && String(item.value).startsWith("Count:"),
  );

/** Hardware pointer and frontmost app, read passively from the worker and LaunchServices. */
async function userState() {
  const permissions = await call("macos_permissions");
  return {
    pointer: permissions.data.hardwarePointer,
    frontmostPid: permissions.data.frontmostPid,
    idle: Number(permissions.data.secondsSinceUserPointerMove),
  };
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
    const before = await userState();
    const front = frontmostApp();
    const details = (await body()) ?? {};
    if (details.skipped) {
      cases.push({
        name,
        status: "skipped",
        ms: Date.now() - started,
        details,
      });
      console.log(`SKIPPED ${name}: ${details.skipped}`);
      return;
    }
    // A test app taking the foreground fails; the user switching apps is only reported.
    const focus = assertUserFocusKept(front, name);
    const after = await userState();
    const elapsed = (Date.now() - started) / 1000;
    if (after.idle < elapsed)
      details.pointer = "user moved the pointer during the case";
    else {
      assert.deepEqual(after.pointer, before.pointer, `${name}: pointer moved`);
      details.pointer = "unchanged";
    }
    details.userFocus = focus.userSwitched ? "user switched apps" : "unchanged";
    const fixture = await readState();
    assert.equal(fixture.active, false, `${name}: fixture became active`);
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

/** Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced) for locating the magenta target. */
function decodePng(bytes: Buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 4;
  const idat: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, "8-bit PNG");
      channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
      assert.ok(channels, `PNG color type ${data[9]}`);
      assert.equal(data[12], 0, "non-interlaced PNG");
    }
    if (type === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const corner =
        y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - corner);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      pixels[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}
function magentaBox(png: ReturnType<typeof decodePng>) {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < png.height; y++)
    for (let x = 0; x < png.width; x++) {
      const at = (y * png.width + x) * png.channels;
      const [r, g, b] = [
        png.pixels[at],
        png.pixels[at + 1],
        png.pixels[at + 2],
      ];
      // Magenta in any display color space; anti-aliased edges are excluded.
      if (r > 200 && g < 100 && b > 200) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  assert.ok(maxX >= 0, "magenta target not found in the capture");
  return { minX, minY, maxX, maxY };
}
async function writeImage(name: string, data: string) {
  await writeFile(resolve(dir, name), Buffer.from(data, "base64"));
}

let outcome = "failed";
try {
  client = await connect("batch-e2e");
  const tools = await client.listTools();
  const permissions = await call("macos_permissions");
  cases.push({
    name: "worker and permissions",
    status:
      permissions.data.accessibility && permissions.data.screenRecording
        ? "passed"
        : "blocked",
    ms: permissions.ms,
    details: {
      buildId: permissions.data.buildId,
      accessibility: permissions.data.accessibility,
      screenRecording: permissions.data.screenRecording,
      batchTool: tools.tools.some((tool) => tool.name === "macos_batch"),
    },
  });
  assert.ok(permissions.data.accessibility, "Accessibility is required");
  execFileSync("open", ["-g", "-n", bundle, "--args", state]);
  const launched = await eventually(
    () => readState().catch(() => ({ pid: 0 }) as FixtureState),
    (value) => value.pid > 0,
    "fixture launch",
    10000,
  );
  pid = launched.pid;
  await Bun.sleep(500);

  await run(
    "success path: every step type, mid-batch capture and final capture",
    async () => {
      await reset();
      const start = await readState();
      const observation = await observe();
      const increment = element(observation, "AXButton", "Increment");
      const noop = element(observation, "AXButton", "No-op");
      const field = element(observation, "AXTextField");
      const slider = element(observation, "AXSlider");
      const lines = element(observation, "AXScrollArea");
      const label = countLabel(observation);
      const sliderPoint = (fraction: number) => ({
        x: slider.bounds.x + slider.bounds.width * fraction,
        y: slider.bounds.y + slider.bounds.height / 2,
      });
      const from = sliderPoint(0.2);
      const to = sliderPoint(0.8);
      const before = Date.now();
      const result = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          {
            type: "click",
            elementId: increment.elementId,
            expect: {
              elementId: label.elementId,
              value: `Count: ${start.count + 1}`,
            },
          },
          {
            type: "type_text",
            text: "Ada",
            expect: { elementId: field.elementId, value: "Ada" },
          },
          // A background arrow key's caret move lands after the action returns, which the
          // light default check does not wait for (docs/features/batch.md item 15f).
          { type: "press_key", key: "left", effect: "full" },
          { type: "wait", ms: 100 },
          { type: "capture" },
          { type: "scroll", ...center(lines), direction: "down", amount: 300 },
          { type: "drag", x: from.x, y: from.y, to_x: to.x, to_y: to.y },
          {
            type: "set_value",
            elementId: field.elementId,
            text: "Ada Lovelace",
          },
          { type: "click", elementId: noop.elementId },
        ],
        finalCapture: true,
      });
      ok(result, "batch");
      // Content only, so clients that read only structuredContent (Codex) still get the images.
      assert.equal(
        result.structured,
        false,
        "macos_batch sets no structuredContent",
      );
      const data = result.data;
      assert.equal(data.status, "completed");
      assert.deepEqual(
        data.steps.map((step: Json) => step.status),
        [
          "dispatched",
          "dispatched",
          "dispatched",
          "waited",
          "captured",
          "dispatched",
          "dispatched",
          "dispatched",
          "dispatched",
        ],
      );
      const effects = data.steps.map((step: Json) => step.effect?.kind ?? null);
      assert.equal(effects[0], "changed", JSON.stringify(data.steps[0].effect));
      assert.match(data.steps[0].effect.summary, /Count: 1|Count: \d+/);
      assert.equal(data.steps[0].expectation.result, "met");
      assert.equal(effects[1], "changed", JSON.stringify(data.steps[1].effect));
      assert.equal(data.steps[1].expectation.result, "met");
      assert.equal(effects[2], "changed", JSON.stringify(data.steps[2].effect));
      assert.equal(effects[5], "changed", JSON.stringify(data.steps[5].effect));
      assert.equal(effects[6], "changed", JSON.stringify(data.steps[6].effect));
      assert.equal(effects[7], "changed", JSON.stringify(data.steps[7].effect));
      assert.equal(
        effects[8],
        "no_visible_change",
        JSON.stringify(data.steps[8].effect),
      );
      // Two captures: the mid-batch one and the final one, each paired with an image.
      assert.equal(result.images.length, 2);
      const mid = data.steps[4];
      assert.equal(mid.observationValid, false);
      assert.equal(mid.capture.coherence.mode, "validated_before_after");
      assert.equal(mid.capture.screenshot.contentIndex, 1);
      assert.ok(data.finalCapture.observationId);
      assert.equal(data.observationId, data.finalCapture.observationId);
      assert.equal(data.requiresObservation, false);
      await writeImage("success-mid.png", result.images[0].data);
      await writeImage("success-final.png", result.images[1].data);
      // The fixture received each step.
      const after = await readState();
      assert.equal(after.count, start.count + 1);
      assert.equal(after.name, "Ada Lovelace");
      assert.ok(after.slider > 50, `slider moved to ${after.slider}`);
      assert.equal(events(after, "noop", before).length, 1);
      // The authorizing observation is consumed, and its refusal names the batch's ID; the
      // replaced mid-batch capture leaves out its ID (881123b1 clicked with one; section 12b).
      assert.equal(mid.capture.observationId, undefined);
      const reused = await call("macos_click", {
        observationId: observation.observationId,
        elementId: increment.elementId,
      });
      assert.equal(
        reused.error?.code,
        "stale_observation",
        JSON.stringify(reused),
      );
      assert.match(
        reused.error?.message ?? "",
        new RegExp(`earlier macos_batch.*${data.observationId}`),
      );
      const next = await call("macos_click", {
        observationId: data.observationId,
        elementId: increment.elementId,
      });
      ok(next, "click with the final capture's observation");
      assert.equal(next.data.effect.kind, "changed");
      await eventually(
        readState,
        (value) => value.count === start.count + 2,
        "click after batch",
      );
      return {
        elapsedMs: data.elapsedMs,
        effects: data.steps.map((step: Json) => ({
          index: step.index,
          type: step.type,
          status: step.status,
          effect: step.effect?.kind,
          summary: step.effect?.summary,
          expectation: step.expectation?.result,
          elapsedMs: step.elapsedMs,
        })),
      };
    },
  );

  await run(
    "invalid step refuses the whole batch before anything runs",
    async () => {
      await reset();
      const start = await readState();
      const observation = await observe();
      const increment = element(observation, "AXButton", "Increment");
      const unknown = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          { type: "click", elementId: increment.elementId },
          { type: "click", elementId: "999999" },
        ],
      });
      assert.equal(
        unknown.error?.code,
        "unknown_element",
        JSON.stringify(unknown),
      );
      assert.equal(unknown.error?.details?.index, 1);
      const outside = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          { type: "click", elementId: increment.elementId },
          { type: "click", x: -50000, y: -50000 },
        ],
      });
      assert.equal(
        outside.error?.code,
        "outside_app_window",
        JSON.stringify(outside),
      );
      // A lease inside a batch is refused by the schema (strict steps), not silently dropped.
      const lease = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          {
            type: "click",
            elementId: increment.elementId,
            foreground: "lease",
          },
        ],
      });
      assert.equal(lease.ok, false);
      const badExpect = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          {
            type: "click",
            elementId: increment.elementId,
            expect: { elementId: "999999", value: "x" },
          },
        ],
      });
      assert.equal(
        badExpect.error?.code,
        "invalid_expectation",
        JSON.stringify(badExpect),
      );
      await Bun.sleep(300);
      const after = await readState();
      assert.equal(after.count, start.count, "nothing was sent");
      // A refused batch never started: the observation still authorizes one action.
      const single = await call("macos_click", {
        observationId: observation.observationId,
        elementId: increment.elementId,
      });
      ok(single, "observation still valid after a refused batch");
      return {
        unknown: unknown.error,
        outside: outside.error?.code,
        lease: lease.error?.message.slice(0, 200),
        badExpect: badExpect.error?.message,
      };
    },
  );

  await run("stop at the first failure; later steps not executed", async () => {
    await reset();
    const start = await readState();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    const result = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "click", elementId: increment.elementId },
        { type: "press_key", key: "cmd+j" },
        { type: "click", elementId: increment.elementId },
        { type: "type_text", text: "never" },
      ],
      finalCapture: true,
    });
    assert.equal(result.ok, false);
    const data = result.data;
    assert.equal(data.status, "stopped");
    assert.equal(data.stoppedAt, 1);
    assert.equal(
      result.error?.code,
      "shortcut_requires_foreground",
      JSON.stringify(result.error),
    );
    assert.deepEqual(
      data.steps.map((step: Json) => step.status),
      // The shortcut was refused before anything was sent: failed, not uncertain.
      ["dispatched", "failed", "not_executed", "not_executed"],
    );
    assert.deepEqual(data.notExecuted, [2, 3]);
    // A refusal leaves the app readable: the final capture still runs and authorizes one action.
    assert.ok(
      data.finalCapture.observationId,
      JSON.stringify(data.finalCapture).slice(0, 300),
    );
    await Bun.sleep(300);
    const after = await readState();
    assert.equal(after.count, start.count + 1, "only the first step ran");
    assert.equal(after.name, "", "the type_text step never ran");
    return {
      error: result.error,
      steps: data.steps.map((step: Json) => step.status),
    };
  });

  await run(
    "stale targets: vanished element, moved element, resized window",
    async () => {
      await reset();
      const results: Record<string, unknown> = {};
      for (const [label, trigger, reason] of [
        ["vanished", "Remove target", "vanished"],
        ["moved", "Shift target", "moved"],
      ] as const) {
        await reset();
        const startedAt = Date.now();
        const observation = await observe();
        const target = element(observation, "AXButton", "Target");
        const result = await call("macos_batch", {
          app: app(),
          observationId: observation.observationId,
          steps: [
            {
              type: "click",
              elementId: element(observation, "AXButton", trigger).elementId,
            },
            { type: "click", elementId: target.elementId },
          ],
        });
        assert.equal(
          result.error?.code,
          "stale_target",
          `${label}: ${JSON.stringify(result.error)}`,
        );
        assert.equal(result.error?.details?.reason, reason);
        assert.equal(result.data.steps[1].status, "failed");
        await Bun.sleep(300);
        const after = await readState();
        assert.equal(
          events(after, "target_pressed", startedAt).length,
          0,
          "the stale target was never pressed",
        );
        assert.equal(events(after, "target_clicked", startedAt).length, 0);
        results[label] = result.error;
      }
      // Coordinates planned against the observed window are refused after the window resized.
      await reset();
      const start = await readState();
      const observation = await observe();
      const increment = element(observation, "AXButton", "Increment");
      const grown = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          {
            type: "click",
            elementId: element(observation, "AXButton", "Grow window")
              .elementId,
          },
          { type: "click", ...center(increment) },
        ],
      });
      assert.equal(
        grown.error?.code,
        "stale_target",
        JSON.stringify(grown.error),
      );
      assert.equal(grown.error?.details?.reason, "window_moved");
      await Bun.sleep(300);
      assert.equal(
        (await readState()).count,
        start.count,
        "the coordinate click never ran",
      );
      results.window = grown.error;
      return results;
    },
  );

  await run("coordinates mapped from a mid-batch capture", async () => {
    await reset();
    const observation = await observe();
    const target = element(observation, "AXButton", "Target");
    const result = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        {
          type: "click",
          elementId: element(observation, "AXButton", "Shift target").elementId,
        },
        { type: "capture" },
        {
          type: "click",
          elementId: element(observation, "AXButton", "No-op").elementId,
        },
      ],
      finalCapture: true,
    });
    ok(result, "batch");
    const mid = result.data.steps[1].capture;
    assert.equal(result.data.steps[1].observationValid, false);
    const image = Buffer.from(result.images[0].data, "base64");
    await writeImage("mapping-mid.png", result.images[0].data);
    const png = decodePng(image);
    assert.equal(png.width, mid.screenshot.pixelWidth);
    const box = magentaBox(png);
    // Pixel → screen point through the capture's own geometry.
    const scale = mid.screenshot.pixelWidth / mid.screenshot.bounds.width;
    const mapped = {
      x: mid.screenshot.bounds.x + (box.minX + box.maxX) / 2 / scale,
      y: mid.screenshot.bounds.y + (box.minY + box.maxY) / 2 / scale,
    };
    // The capture's observation agrees with its image, and the target moved since the batch's observation.
    const inCapture = element(mid, "AXButton", "Target");
    assert.ok(
      Math.abs(center(inCapture).x - mapped.x) < 3 &&
        Math.abs(center(inCapture).y - mapped.y) < 3,
      `image and observation disagree: ${JSON.stringify({ mapped, element: inCapture.bounds })}`,
    );
    assert.ok(
      center(inCapture).x - center(target).x > 60,
      "the target moved right",
    );
    // The final capture shows the same window geometry, so the mapped point is still valid.
    const final = result.data.finalCapture;
    assert.deepEqual(final.screenshot.bounds, mid.screenshot.bounds);
    const before = Date.now();
    const click = await call("macos_click", {
      observationId: result.data.observationId,
      x: mapped.x,
      y: mapped.y,
    });
    ok(click, "coordinate click");
    const after = await eventually(
      readState,
      (value) => events(value, "target_clicked", before).length === 1,
      "target clicked at the mapped point",
    );
    return {
      box,
      scale,
      mapped,
      targetBefore: target.bounds,
      targetInCapture: inCapture.bounds,
      fixturePoint: events(after, "target_clicked", before)[0],
      clickEffect: click.data.effect,
    };
  });

  await run(
    "effects: changed, no_visible_change and unknown (single tools)",
    async () => {
      await reset();
      const start = await readState();
      let observation = await observe();
      const changed = await call("macos_click", {
        observationId: observation.observationId,
        elementId: element(observation, "AXButton", "Increment").elementId,
      });
      ok(changed, "increment");
      assert.equal(
        changed.data.effect.kind,
        "changed",
        JSON.stringify(changed.data.effect),
      );
      assert.match(
        changed.data.effect.summary,
        new RegExp(`Count: ${start.count + 1}`),
      );
      observation = await observe();
      const quiet = await call("macos_click", {
        observationId: observation.observationId,
        elementId: element(observation, "AXButton", "No-op").elementId,
      });
      ok(quiet, "no-op");
      assert.equal(
        quiet.data.effect.kind,
        "no_visible_change",
        JSON.stringify(quiet.data.effect),
      );
      // Compact by default: kind and a one-line summary; details only with effect: "full".
      for (const effect of [changed.data.effect, quiet.data.effect]) {
        assert.deepEqual(Object.keys(effect).sort(), ["kind", "summary"]);
        assert.ok(
          effect.summary.length <= 160 && !effect.summary.includes("\n"),
        );
      }
      observation = await observe();
      const full = await call("macos_click", {
        observationId: observation.observationId,
        elementId: element(observation, "AXButton", "Increment").elementId,
        effect: "full",
      });
      ok(full, "full effect");
      assert.equal(full.data.effect.kind, "changed");
      assert.ok(
        full.data.effect.details?.changes?.values?.length,
        JSON.stringify(full.data.effect),
      );
      // A canvas click changes pixels that accessibility cannot see: unknown, never "no change".
      const beforeCanvas = await observe();
      // The canvas (no accessibility element) sits between the slider and the scroll area.
      const slider = element(beforeCanvas, "AXSlider");
      const scroll = element(beforeCanvas, "AXScrollArea");
      const canvasCenter = {
        x: slider.bounds.x + 120,
        y: (slider.bounds.y + slider.bounds.height + scroll.bounds.y) / 2,
      };
      const dotsBefore = (await readState()).canvasDots;
      const opaque = await call("macos_click", {
        observationId: beforeCanvas.observationId,
        ...canvasCenter,
      });
      ok(opaque, "canvas click");
      assert.equal(
        opaque.data.effect.kind,
        "unknown",
        JSON.stringify(opaque.data.effect),
      );
      const after = await eventually(
        readState,
        (value) => value.canvasDots === dotsBefore + 1,
        "canvas click delivered",
      );
      return {
        changed: changed.data.effect,
        full: full.data.effect,
        noVisibleChange: quiet.data.effect,
        unknown: opaque.data.effect,
        canvasDots: after.canvasDots,
      };
    },
  );

  // docs/features/batch.md items 36-41: the single tools' pre-act checks in steps.
  await run("steps run the single tools' native-action checks", async () => {
    const results: Record<string, unknown> = {};
    const since = async (at: number, names: string[]) =>
      (await readState()).events.filter(
        (item) => item.at >= at && names.includes(item.name),
      );
    // target "focused": the field the reset focused, named in every step's result.
    await reset();
    let observation = await observe();
    const focused = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "type_text", text: "Grace", target: "focused" },
        { type: "press_key", key: "left", target: "focused" },
        { type: "click", target: "focused" },
      ],
    });
    ok(focused, "focused steps");
    for (const step of focused.data.steps)
      assert.equal(
        step.result?.focusedTarget?.role,
        "AXTextField",
        JSON.stringify(step),
      );
    // Typing records no fixture event, so the field is read back through an observation.
    assert.equal(element(await observe(), "AXTextField").value, "Grace");
    results.focused = focused.data.steps.map((step: Json) => ({
      status: step.status,
      focusedTarget: step.result.focusedTarget,
    }));

    // Nothing focused: the step is refused before anything is sent; later steps never run.
    await reset();
    let at = Date.now();
    await command("unfocus");
    await eventually(
      async () => since(at, ["unfocused"]),
      (events) => events.length > 0,
      "fixture unfocused",
    );
    observation = await observe();
    let increment = element(observation, "AXButton", "Increment");
    let start = await readState();
    const unfocused = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "click", elementId: increment.elementId },
        { type: "type_text", text: "nowhere", target: "focused" },
        { type: "click", elementId: increment.elementId },
      ],
    });
    assert.equal(unfocused.ok, false);
    assert.equal(unfocused.error?.code, "no_focused_element");
    assert.deepEqual(
      unfocused.data.steps.map((step: Json) => step.status),
      ["dispatched", "failed", "not_executed"],
    );
    await Bun.sleep(400);
    let state = await readState();
    assert.equal(state.count, start.count + 1, "only the first click ran");
    assert.equal(
      element(await observe(), "AXTextField").value ?? "",
      "",
      "nothing was typed",
    );
    results.unfocused = unfocused.data.steps.map((step: Json) => step.status);

    // Hover in the background on an AppKit app: refused like macos_move, nothing sent.
    await reset();
    observation = await observe();
    increment = element(observation, "AXButton", "Increment");
    start = await readState();
    const hover = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "click", elementId: increment.elementId },
        { type: "move", elementId: increment.elementId },
        { type: "click", elementId: increment.elementId },
      ],
    });
    assert.equal(hover.ok, false);
    assert.equal(hover.error?.code, "hover_requires_foreground");
    assert.deepEqual(
      hover.data.steps.map((step: Json) => step.status),
      ["dispatched", "failed", "not_executed"],
    );
    await Bun.sleep(400);
    state = await readState();
    assert.equal(state.count, start.count + 1, "only the first click ran");
    results.hover = hover.data.steps[1].error;

    // A drag path across the canvas: down at the first point, drags through the middle one, up at
    // the last (canvas coordinates are not flipped: y grows upwards).
    await reset();
    observation = await observe();
    const slider = element(observation, "AXSlider");
    const scroll = element(observation, "AXScrollArea");
    const y = (slider.bounds.y + slider.bounds.height + scroll.bounds.y) / 2;
    const path = [
      { x: slider.bounds.x + 40, y: y - 15 },
      { x: slider.bounds.x + 120, y: y + 15 },
      { x: slider.bounds.x + 200, y: y - 10 },
    ];
    at = Date.now();
    const drag = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [{ type: "drag", points: path }],
    });
    ok(drag, "drag path");
    const delivered = await eventually(
      async () => since(at, ["canvas_click", "canvas_drag", "canvas_up"]),
      (events) => events.some((item) => item.name === "canvas_up"),
      "drag delivered",
    );
    const down = delivered.find((item) => item.name === "canvas_click");
    const up = delivered.find((item) => item.name === "canvas_up");
    assert.ok(down && up, JSON.stringify(delivered));
    const near = (item: Json, point: { x: number; y: number }, tolerance = 3) =>
      Math.abs(Number(item.x) - Number(down?.x) - (point.x - path[0].x)) <=
        tolerance &&
      Math.abs(Number(item.y) - Number(down?.y) + (point.y - path[0].y)) <=
        tolerance;
    assert.ok(near(up, path[2]), JSON.stringify({ down, up }));
    // The drag passed through the middle point. Samples are 8 pt apart, and AppKit may coalesce
    // one of them, the vertex included (seen in a foreground run in a VM: every fourth sample
    // missing), so a sample within one step of the vertex counts.
    const throughMiddle = (item: Json) =>
      Math.abs(Number(item.x) - Number(down?.x) - (path[1].x - path[0].x)) <=
        12 &&
      Math.abs(Number(item.y) - Number(down?.y) + (path[1].y - path[0].y)) <= 4;
    assert.ok(
      delivered.some(
        (item) => item.name === "canvas_drag" && throughMiddle(item),
      ),
      JSON.stringify(delivered),
    );
    results.drag = {
      route: drag.data.steps[0].result?.drag,
      events: delivered.length,
    };

    // Invalid combinations refuse the whole batch before anything runs.
    await reset();
    observation = await observe();
    increment = element(observation, "AXButton", "Increment");
    start = await readState();
    const refusals: Record<string, string | undefined> = {};
    for (const [label, step] of [
      [
        "element and focused",
        { type: "click", elementId: increment.elementId, target: "focused" },
      ],
      [
        "drag point outside",
        {
          type: "drag",
          points: [path[0], { x: -5000, y: -5000 }],
        },
      ],
      [
        "drag points and coordinates",
        { type: "drag", points: path, x: path[0].x, y: path[0].y },
      ],
    ] as const) {
      const reply = await call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [{ type: "click", elementId: increment.elementId }, step],
      });
      assert.equal(reply.ok, false, label);
      refusals[label] = reply.error?.code;
    }
    assert.deepEqual(refusals, {
      "element and focused": "invalid_step",
      "drag point outside": "outside_app_window",
      "drag points and coordinates": "invalid_step",
    });
    await Bun.sleep(300);
    assert.equal((await readState()).count, start.count, "nothing ran");
    results.refusals = refusals;
    return results;
  });

  // docs/features/tool-loop.md, section 1: each single action returns the next observation.
  await run("single actions return the next observation", async () => {
    await reset();
    const start = await readState();
    const startedAt = Date.now();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    const first = await call("macos_click", {
      observationId: observation.observationId,
      elementId: increment.elementId,
    });
    ok(first, "click with an observation");
    const next = String(first.data.observationId ?? "");
    assert.equal(next.length, 36, JSON.stringify(first.data));
    assert.notEqual(next, observation.observationId);
    assert.equal(first.data.requiresObservation, undefined);
    assert.equal(first.data.elements, undefined, "nothing new appeared");
    const reused = await call("macos_click", {
      observationId: observation.observationId,
      elementId: increment.elementId,
    });
    assert.equal(reused.error?.code, "stale_observation");
    // The refusal names the action that used it and the ID it returned; the ID leads the
    // result (section 11aa).
    assert.match(
      reused.error?.message ?? "",
      new RegExp(
        `used by an earlier click.*observationId it returned \\(${next}\\) is the current observation`,
      ),
    );
    assert.ok(
      Object.keys(first.data).indexOf("observationId") <= 1,
      Object.keys(first.data).join(),
    );
    // The returned ID authorizes the next action on an element seen before.
    const second = await call("macos_click", {
      observationId: next,
      elementId: increment.elementId,
    });
    ok(second, "click with the returned observation");
    await eventually(
      readState,
      (value) => value.count === start.count + 2,
      "two increments",
    );
    // New UI: the panel's control comes back with an ID the next action can use.
    const opened = await call("macos_click", {
      observationId: String(second.data.observationId),
      elementId: element(observation, "AXButton", "Open now").elementId,
    });
    ok(opened, "open the panel");
    const lines = (opened.data.elements ?? []) as string[];
    const closeLine = lines.find((line) =>
      line.includes('AXButton "Close panel"'),
    );
    assert.ok(closeLine, JSON.stringify(opened.data));
    const closed = await call("macos_click", {
      observationId: String(opened.data.observationId),
      elementId: closeLine.match(/\[([^\]]+)\]/)?.[1],
    });
    ok(closed, "close the panel by its returned element ID");
    await eventually(
      readState,
      (value) =>
        !value.panelOpen &&
        events(value, "panel_closed", startedAt).length === 1,
      "panel closed",
    );
    // An element carried over from the observation that moved since is refused.
    const shifted = await call("macos_click", {
      observationId: String(closed.data.observationId),
      elementId: element(observation, "AXButton", "Shift target").elementId,
    });
    ok(shifted, "shift the target");
    const moved = await call("macos_click", {
      observationId: String(shifted.data.observationId),
      elementId: element(observation, "AXButton", "Target").elementId,
    });
    assert.equal(
      moved.error?.code,
      "element_changed",
      JSON.stringify(moved.error),
    );
    assert.equal(moved.data.observationId, undefined, "no ID after a refusal");
    // A window that resized drops out: coordinates planned before are refused.
    await reset();
    const fresh = await observe();
    const grown = await call("macos_click", {
      observationId: fresh.observationId,
      elementId: element(fresh, "AXButton", "Grow window").elementId,
    });
    ok(grown, "grow the window");
    const countBefore = (await readState()).count;
    const point = await call("macos_click", {
      observationId: String(grown.data.observationId),
      ...center(element(fresh, "AXButton", "Increment")),
    });
    assert.equal(
      point.error?.code,
      "outside_app_window",
      JSON.stringify(point.error),
    );
    assert.match(String(point.error?.message), /moved, resized or opened/);
    await Bun.sleep(300);
    const after = await readState();
    assert.equal(after.count, countBefore, "the coordinate click never ran");
    assert.equal(
      events(after, "target_pressed", startedAt).length,
      0,
      "the moved target was never pressed",
    );
    return {
      first: first.data,
      panelElements: lines,
      moved: moved.error,
      point: point.error,
    };
  });

  // A trailing newline into a one-line field is Return, not text (docs/features/tool-loop.md).
  await run(
    "a trailing newline in a one-line field presses Return",
    async () => {
      await reset();
      const startedAt = Date.now();
      const observation = await observe();
      const typed = await call("macos_type_text", {
        observationId: observation.observationId,
        text: "Grace Hopper\n",
      });
      ok(typed, "type with a trailing newline");
      assert.equal(typed.data.submitted, "return", JSON.stringify(typed.data));
      const after = await eventually(
        readState,
        (value) => events(value, "name_submitted", startedAt).length === 1,
        "Return reached the field",
      );
      assert.equal(after.name, "Grace Hopper");
      assert.equal(
        events(after, "name_submitted", startedAt)[0].value,
        "Grace Hopper",
      );
      return { result: typed.data, name: after.name };
    },
  );

  // An AXPress the app answers late (-25204) is reported with its effect, not refused.
  await run("an AX press the app answers late is reported", async () => {
    await reset();
    const startedAt = Date.now();
    const observation = await observe();
    const slow = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Slow press").elementId,
    });
    ok(slow, "late press");
    assert.match(String(slow.data.message), /-25204/);
    assert.equal(
      slow.data.observationId,
      undefined,
      "no ID after a late press",
    );
    await eventually(
      readState,
      (value) => events(value, "slow_pressed", startedAt).length === 1,
      "the late press landed once",
      15000,
    );
    return { result: slow.data };
  });

  // A press the app answers late because it opened a dialog (Script Editor's Run, 8887a199): the
  // single tool returns a fresh observation listing the dialog; a batch reports the step as
  // unconfirmed and stops, with its final capture (docs/features/tool-loop.md, section 12d).
  await run("a press that opens a dialog and answers late", async () => {
    await reset();
    const startedAt = Date.now();
    let observation = await observe();
    const pressed = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Dialog press").elementId,
    });
    ok(pressed, "late press");
    assert.match(String(pressed.data.message), /-25204/);
    assert.match(String(pressed.data.message), /unconfirmed/);
    const lines = (pressed.data.elements ?? []) as string[];
    const dismissLine = lines.find((line) =>
      line.includes('AXButton "Dismiss dialog"'),
    );
    assert.ok(
      typeof pressed.data.observationId === "string" && dismissLine,
      JSON.stringify(pressed.data),
    );
    const dismissed = await call("macos_click", {
      observationId: String(pressed.data.observationId),
      elementId: dismissLine.match(/\[([^\]]+)\]/)?.[1],
    });
    ok(dismissed, "dismiss the dialog with the returned observation");
    await eventually(
      readState,
      (value) =>
        !value.dialogOpen &&
        events(value, "dialog_press_returned", startedAt).length === 1,
      "dialog dismissed",
    );
    await reset();
    const batchStarted = Date.now();
    const start = await readState();
    observation = await observe();
    const batch = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        {
          type: "click",
          elementId: element(observation, "AXButton", "Dialog press").elementId,
        },
        {
          type: "click",
          elementId: element(observation, "AXButton", "Increment").elementId,
        },
      ],
      finalCapture: true,
    });
    ok(batch, "a batch with a late press is not an error");
    assert.equal(batch.data.status, "unconfirmed", JSON.stringify(batch.data));
    assert.equal(batch.data.steps[0].status, "dispatched");
    assert.equal(batch.data.steps[1].status, "not_executed");
    assert.equal(
      batch.data.observationId,
      batch.data.finalCapture.observationId,
    );
    const dialogButton = (batch.data.finalCapture.elements as Json[]).find(
      (item) => item.role === "AXButton" && item.title === "Dismiss dialog",
    );
    assert.ok(dialogButton, "the final capture shows the dialog");
    ok(
      await call("macos_click", {
        observationId: batch.data.observationId,
        elementId: dialogButton.elementId,
      }),
      "dismiss with the final capture's observation",
    );
    const after = await eventually(
      readState,
      (value) =>
        !value.dialogOpen &&
        events(value, "dialog_press_returned", batchStarted).length === 1,
      "dialog dismissed after the batch",
    );
    assert.equal(
      after.count,
      start.count,
      "the step after the late press did not run",
    );
    return { single: pressed.data.message, batch: batch.data.message };
  });

  // Refusals that sent nothing leave their observation valid (round 3, 92ee67c9 and 2c38b942;
  // section 12a); a slider takes a number and steps when its value is not settable (12h).
  await run("a refusal that sent nothing keeps its observation", async () => {
    await reset();
    const start = await readState();
    const observation = await observe();
    const shortcut = await call("macos_press_key", {
      observationId: observation.observationId,
      key: "cmd+ctrl+shift+9",
    });
    assert.equal(
      shortcut.error?.code,
      "shortcut_requires_foreground",
      JSON.stringify(shortcut.error),
    );
    const volume = element(observation, "AXSlider", "Output volume");
    const word = await call("macos_set_value", {
      observationId: observation.observationId,
      elementId: volume.elementId,
      text: "loud",
    });
    assert.equal(word.error?.code, "invalid_input", JSON.stringify(word.error));
    assert.match(word.error?.message ?? "", /takes a number.*Nothing was sent/);
    const stepped = await call("macos_set_value", {
      observationId: observation.observationId,
      elementId: volume.elementId,
      text: "0.5",
    });
    ok(stepped, "the same observation sets the slider after two refusals");
    assert.equal(stepped.data.slider.route, "increment");
    assert.equal(stepped.data.slider.value, 0.5);
    const afterStep = await eventually(
      readState,
      (value) => value.stepSlider === 0.5,
      "the step slider reached 0.5",
    );
    const fresh = await observe();
    const settable = await call("macos_set_value", {
      observationId: fresh.observationId,
      elementId: element(fresh, "AXSlider").elementId,
      text: "60",
    });
    ok(settable, "set a settable slider by number");
    assert.equal(settable.data.slider.route, "value");
    assert.equal(settable.data.slider.value, 60);
    await eventually(
      readState,
      (value) => value.slider === 60,
      "the slider reached 60",
    );
    assert.equal(afterStep.count, start.count);
    return { stepped: stepped.data.slider, settable: settable.data.slider };
  });

  // A stale ID's refusal names what replaced it (305d182d: a captureId sent after another action
  // returned the next observation; section 12b), and a captureId refusal converts points (12c).
  await run("stale IDs name what replaced them", async () => {
    await reset();
    const start = await readState();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    const capture = await windowShot();
    const clicked = await call("macos_click", {
      observationId: observation.observationId,
      elementId: increment.elementId,
    });
    ok(clicked, "click with the observation");
    const replaced = await call("macos_click", {
      observationId: capture.captureId,
      x: 5,
      y: 5,
    });
    assert.equal(
      replaced.error?.code,
      "stale_observation",
      JSON.stringify(replaced.error),
    );
    assert.match(
      replaced.error?.message ?? "",
      new RegExp(
        `replaced by a newer observation.*${clicked.data.observationId}`,
      ),
    );
    const unknown = await call("macos_click", {
      observationId: "00000000-0000-4000-8000-000000000000",
      elementId: increment.elementId,
    });
    assert.match(unknown.error?.message ?? "", /not known to this session/);
    // Points passed with a captureId: the refusal names the pixel they are in the image, and the
    // capture still authorizes the click.
    const image = await windowShot();
    const scale = image.pixelWidth / image.bounds.width;
    const point = center(increment);
    // A screen point inside the window that is outside the image as a pixel: a window corner,
    // whichever lies beyond the image's size (the window's screen origin varies with the layout).
    const { x: bx, y: by, width: bw, height: bh } = image.bounds;
    const outside = [
      { x: bx + bw - 2, y: by + bh - 2 },
      { x: bx + 2, y: by + bh - 2 },
      { x: bx + bw - 2, y: by + 2 },
      { x: bx + 2, y: by + 2 },
    ].find(
      (p) =>
        p.x < 0 || p.y < 0 || p.x > image.pixelWidth || p.y > image.pixelHeight,
    ) ?? { x: image.pixelWidth + 50, y: 10 };
    const refused = await call("macos_click", {
      observationId: image.captureId,
      x: outside.x,
      y: outside.y,
    });
    assert.equal(
      refused.error?.code,
      "outside_app_window",
      JSON.stringify(refused.error ?? refused.data),
    );
    assert.match(refused.error?.message ?? "", /pixels per point/);
    if (
      outside.x >= bx &&
      outside.x <= bx + bw &&
      outside.y >= by &&
      outside.y <= by + bh
    ) {
      const pixel = `pixel (${Math.round(((outside.x - bx) * image.pixelWidth) / bw)}, ${Math.round(((outside.y - by) * image.pixelHeight) / bh)})`;
      assert.ok(
        (refused.error?.message ?? "").includes(pixel),
        `${pixel} not in ${refused.error?.message}`,
      );
    }
    ok(
      await call("macos_click", {
        observationId: image.captureId,
        x: Math.round((point.x - image.bounds.x) * scale),
        y: Math.round((point.y - image.bounds.y) * scale),
      }),
      "the refused capture still authorizes a click",
    );
    await eventually(
      readState,
      (value) => value.count === start.count + 2,
      "two increments",
    );
    return {
      replaced: replaced.error?.message,
      refused: refused.error?.message,
    };
  });

  await run("expectations: met, unmet and timeout", async () => {
    await reset();
    const start = await readState();
    const results: Record<string, unknown> = {};
    // met: an observed element's value.
    let observation = await observe();
    const met = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Increment").elementId,
      expect: {
        elementId: countLabel(observation).elementId,
        value: `Count: ${start.count + 1}`,
      },
    });
    ok(met, "met");
    assert.equal(
      met.data.expectation.result,
      "met",
      JSON.stringify(met.data.expectation),
    );
    results.elementMet = met.data.expectation;
    // unmet: the panel opens 600 ms later; timeoutMs 0 checks once after the settle.
    observation = await observe();
    const unmet = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Open panel").elementId,
      expect: { window: { title: "Batch Panel" } },
    });
    ok(unmet, "unmet");
    assert.equal(
      unmet.data.expectation.result,
      "unmet",
      JSON.stringify(unmet.data.expectation),
    );
    results.windowUnmet = unmet.data.expectation;
    await eventually(
      readState,
      (value) => value.panelOpen,
      "panel opened later",
    );
    await reset();
    // met: a macos_wait edge condition whose baseline was taken before the action.
    observation = await observe();
    const created = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Open panel").elementId,
      expect: { wait: { kind: "window", event: "created" }, timeoutMs: 3000 },
    });
    ok(created, "wait met");
    assert.equal(
      created.data.expectation.result,
      "met",
      JSON.stringify(created.data.expectation),
    );
    assert.ok(
      created.data.expectation.elapsedMs >= 200,
      "matched only once the panel opened",
    );
    results.waitMet = created.data.expectation;
    await reset();
    // timeout: nothing ever shows that title.
    observation = await observe();
    const timeout = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "No-op").elementId,
      expect: {
        wait: {
          kind: "element",
          state: "appears",
          match: { title: "Never shown" },
        },
        timeoutMs: 600,
      },
    });
    ok(timeout, "timeout");
    assert.equal(
      timeout.data.expectation.result,
      "timeout",
      JSON.stringify(timeout.data.expectation),
    );
    assert.ok(timeout.data.expectation.elapsedMs >= 550, "waited the timeout");
    results.waitTimeout = timeout.data.expectation;
    // Level conditions count only after the action: the target existed before, not after.
    observation = await observe();
    const level = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Remove target").elementId,
      expect: {
        wait: {
          kind: "element",
          state: "appears",
          match: { role: "AXButton", title: "Target" },
        },
      },
    });
    ok(level, "level");
    assert.equal(
      level.data.expectation.result,
      "unmet",
      JSON.stringify(level.data.expectation),
    );
    results.levelAfterAction = level.data.expectation;
    await reset();
    // gone: an element expectation by identity.
    observation = await observe();
    const gone = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Remove target").elementId,
      expect: {
        elementId: element(observation, "AXButton", "Target").elementId,
        state: "gone",
      },
    });
    ok(gone, "gone");
    assert.equal(
      gone.data.expectation.result,
      "met",
      JSON.stringify(gone.data.expectation),
    );
    results.goneMet = gone.data.expectation;
    await reset();
    // In a batch an unmet expectation stops it.
    const before = await readState();
    observation = await observe();
    const batch = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        {
          type: "click",
          elementId: element(observation, "AXButton", "Open panel").elementId,
          expect: { window: { title: "Batch Panel" } },
        },
        {
          type: "click",
          elementId: element(observation, "AXButton", "Increment").elementId,
        },
      ],
    });
    assert.equal(
      batch.error?.code,
      "expectation_unmet",
      JSON.stringify(batch.error),
    );
    assert.deepEqual(
      batch.data.steps.map((step: Json) => step.status),
      ["dispatched", "not_executed"],
    );
    await Bun.sleep(800);
    assert.equal(
      (await readState()).count,
      before.count,
      "the step after the unmet expectation never ran",
    );
    results.batchStop = batch.error;
    // Every expectation wait released its resources.
    const feedback = await call("macos_feedback");
    const waits = feedback.data.waits;
    assert.equal(waits.active, 0, JSON.stringify(waits));
    for (const key of [
      "axObservers",
      "axRegistrations",
      "workspaceObservers",
      "screenStreams",
      "fileSources",
    ])
      assert.equal(waits[key], 0, `${key}: ${JSON.stringify(waits)}`);
    results.waits = waits;
    return results;
  });

  // docs/features/protocol.md, items 2–4 and 7: the worker's step lines become progress with
  // total = steps, bounded in rate.
  await run("progress notifications report batch steps", async () => {
    await reset();
    const start = await readState();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    type Note = {
      at: number;
      progress: number;
      total?: number;
      message?: string;
    };
    const notes: Note[] = [];
    const started = Date.now();
    const result = await client.callTool(
      {
        name: "macos_batch",
        arguments: {
          app: app(),
          observationId: observation.observationId,
          steps: [
            { type: "click", elementId: increment.elementId },
            { type: "wait", ms: 1500 },
            { type: "wait", ms: 1500 },
            { type: "click", elementId: increment.elementId },
          ],
        },
      },
      {
        timeout: 60000,
        onprogress: (value) =>
          notes.push({ at: Date.now() - started, ...value }),
      },
    );
    assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 400));
    assert.ok(
      notes.length >= 2 && notes.length <= 5,
      `${notes.length} notifications`,
    );
    assert.ok((notes[0]?.at ?? 0) >= 900, `first after ${notes[0]?.at} ms`);
    for (const [index, note] of notes.entries()) {
      assert.equal(note.total, 4, "total is the step count");
      assert.ok(note.progress >= 0 && note.progress <= 4);
      assert.match(note.message ?? "", /^macos_batch: step \d of 4/);
      if (index > 0) {
        const previous = notes[index - 1] as Note;
        assert.ok(note.progress > previous.progress, "progress increases");
        assert.ok(
          note.at - previous.at >= 800,
          `gap ${note.at - previous.at} ms`,
        );
      }
    }
    assert.ok(
      notes.some((note) => /\(wait\)/.test(note.message ?? "")),
      "names the running step kind",
    );
    assert.equal((await readState()).count, start.count + 2);
    return { notes };
  });

  await run("external input interrupts a batch", async () => {
    await reset();
    const start = await readState();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    const pending = call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "click", elementId: increment.elementId },
        { type: "wait", ms: 3000 },
        { type: "click", elementId: increment.elementId },
        { type: "click", elementId: increment.elementId },
      ],
      finalCapture: true,
    });
    await eventually(
      readState,
      (value) => value.count === start.count + 1,
      "first step ran",
    );
    await Bun.sleep(300);
    const injected = spawnSync(injector, [String(pid)], { encoding: "utf8" });
    assert.equal(injected.status, 0, injected.stderr);
    const result = await pending;
    assert.equal(result.data.status, "stopped");
    assert.ok(
      [
        "user_interaction_active",
        "user_intervention_requires_observation",
      ].includes(result.error?.code ?? ""),
      JSON.stringify(result.error),
    );
    assert.equal(result.data.stoppedAt, 1);
    assert.deepEqual(
      result.data.steps.map((step: Json) => step.status),
      ["dispatched", "failed", "not_executed", "not_executed"],
    );
    assert.equal(
      result.data.finalCapture.skipped,
      result.error?.code,
      "no capture after external input",
    );
    assert.ok(result.ms < 3000, `stopped during the wait (${result.ms} ms)`);
    await Bun.sleep(400);
    assert.equal(
      (await readState()).count,
      start.count + 1,
      "later steps never ran",
    );
    // A fresh read after the quiet period acknowledges the interruption; the next action may run.
    const fresh = await observe();
    assert.equal(fresh.intervention.requiresRequery, false);
    return { error: result.error, ms: result.ms };
  });

  await run("MCP cancellation stops a running batch", async () => {
    await reset();
    const start = await readState();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    const controller = new AbortController();
    const pending = call(
      "macos_batch",
      {
        app: app(),
        observationId: observation.observationId,
        steps: [
          { type: "click", elementId: increment.elementId },
          { type: "wait", ms: cancelWaitMs },
          { type: "click", elementId: increment.elementId },
        ],
      },
      controller.signal,
    );
    await eventually(
      readState,
      (value) => value.count === start.count + 1,
      "first step ran",
    );
    const firstAt = Date.now();
    await Bun.sleep(300);
    const cancelledAt = Date.now();
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    // Past the wait's end (a quiet period: only time shows a step that never ran).
    await Bun.sleep(
      Math.max(0, firstAt + cancelWaitMs + nextStepMs - Date.now()),
    );
    const after = await readState();
    assert.equal(
      after.count,
      start.count + 1,
      `the step after the cancelled wait never ran: ${JSON.stringify({
        error: result.error,
        resultMs: result.ms,
        incrementsAfterCancelMs: after.events
          .filter(
            (item) =>
              item.name === "increment" && item.at >= cancelledAt - 5000,
          )
          .map((item) => Math.round(item.at - cancelledAt)),
      })}`,
    );
    // The server opens a new native connection for the next request.
    const fresh = await observe();
    assert.ok(fresh.observationId);
    return { error: result.error, checkedAfterMs: Date.now() - cancelledAt };
  });

  await run("a batch cancelled while queued never starts", async () => {
    await reset();
    const start = await readState();
    // A batch on a second fixture instance holds this server's native connection; observations are
    // per app, so the first instance's stays valid. (A wait no longer holds the connection: it runs
    // beside the session's other requests.)
    const holderState = resolve(dir, "holder.json");
    execFileSync("open", ["-g", "-n", bundle, "--args", holderState]);
    const holder = await eventually(
      () =>
        readFile(holderState, "utf8")
          .then((text) => JSON.parse(text) as FixtureState)
          .catch(() => ({ pid: 0 }) as FixtureState),
      (value) => value.pid > 0,
      "second fixture launch",
      10000,
    );
    try {
      await Bun.sleep(500);
      const held = await call("macos_observe", { app: String(holder.pid) });
      ok(held, "observe the second instance");
      const observation = await observe();
      const increment = element(observation, "AXButton", "Increment");
      const blocking = call("macos_batch", {
        app: String(holder.pid),
        observationId: held.data.observationId,
        steps: [{ type: "wait", ms: 1500 }],
      });
      await Bun.sleep(200);
      const controller = new AbortController();
      const queued = call(
        "macos_batch",
        {
          app: app(),
          observationId: observation.observationId,
          steps: [{ type: "click", elementId: increment.elementId }],
        },
        controller.signal,
      );
      await Bun.sleep(200);
      controller.abort();
      const [first, batch] = await Promise.all([blocking, queued]);
      ok(first, "the holding batch");
      assert.equal(batch.ok, false);
      await Bun.sleep(800);
      assert.equal(
        (await readState()).count,
        start.count,
        "the batch never ran",
      );
      // It was never sent, so its observation was not consumed.
      const single = await call("macos_click", {
        observationId: observation.observationId,
        elementId: increment.elementId,
      });
      ok(single, "observation still valid");
      return { holder: first.data?.status, batch: batch.error };
    } finally {
      await writeFile(`${holderState}.cmd.1`, "quit");
      await Bun.sleep(500);
      try {
        process.kill(holder.pid, 0);
        process.kill(holder.pid);
      } catch {}
    }
  });

  await run("gateway: cancelling a running batch stops it", async () => {
    await reset();
    const start = await readState();
    // Executor's path: every call is a fresh stdio client of dist/gateway.js, which keeps the
    // session's server in its daemon, on this run's private socket directory.
    const gatewayEnv = {
      ...env,
      MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir(),
    };
    const gatewayCall = async (
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      const front = new Client({ name: "batch-gateway-e2e", version: "1" });
      await front.connect(
        new StdioClientTransport({
          command: "node",
          args: [resolve(root, "dist/gateway.js")],
          env: gatewayEnv,
          stderr: "pipe",
        }),
      );
      try {
        return await front.callTool(
          { name, arguments: args },
          { timeout: 120000, signal },
        );
      } finally {
        await front.close().catch(() => {});
      }
    };
    const text = (result: Json) =>
      (result.content as { type: string; text?: string }[])
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
    let sessionId = "";
    try {
      const opened = await gatewayCall("session_open", {});
      sessionId = JSON.parse(text(opened)).session_id;
      const observed = await gatewayCall("macos_observe", {
        session_id: sessionId,
        app: app(),
      });
      // Element IDs belong to the gateway session's own server: read them from its observation.
      const observation = (observed.structuredContent as Json)?.data;
      assert.ok(observation?.observationId, text(observed).slice(0, 300));
      const observationId = observation.observationId;
      const increment = element(observation, "AXButton", "Increment");
      const controller = new AbortController();
      const pending = gatewayCall(
        "macos_batch",
        {
          session_id: sessionId,
          app: app(),
          observationId,
          steps: [
            { type: "click", elementId: increment.elementId },
            { type: "wait", ms: cancelWaitMs },
            { type: "click", elementId: increment.elementId },
          ],
        },
        controller.signal,
      ).catch((error) => error);
      await eventually(
        readState,
        (value) => value.count === start.count + 1,
        "first step ran through the gateway",
      );
      const firstAt = Date.now();
      await Bun.sleep(300);
      controller.abort();
      await pending;
      // Past the wait's end (a quiet period: only time shows a step that never ran).
      await Bun.sleep(
        Math.max(0, firstAt + cancelWaitMs + nextStepMs - Date.now()),
      );
      assert.equal(
        (await readState()).count,
        start.count + 1,
        "the step after the cancelled wait never ran",
      );
      return { sessionId };
    } finally {
      if (sessionId)
        await gatewayCall("session_close", { session_id: sessionId }).catch(
          () => {},
        );
      spawnSync("node", [resolve(root, "dist/gateway.js"), "--stop"], {
        env: gatewayEnv,
        timeout: 10000,
      });
    }
  });

  await run("Stop from the menu during a batch", async () => {
    if (!foregroundTests)
      return { skipped: `${foregroundSkipReason} (opens the status menu)` };
    const attempts: Json[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      await reset();
      const start = await readState();
      const observation = await observe();
      const increment = element(observation, "AXButton", "Increment");
      // The session's native connection is FIFO. Read its PID before starting the batch;
      // requesting it during the batch waits for completion and presses Stop too late.
      const permissionsNow = await call("macos_permissions");
      const pending = call("macos_batch", {
        app: app(),
        observationId: observation.observationId,
        steps: [
          { type: "click", elementId: increment.elementId },
          { type: "wait", ms: 4000 },
          { type: "click", elementId: increment.elementId },
        ],
      });
      await eventually(
        readState,
        (value) => value.count === start.count + 1,
        "first step ran",
      );
      const pressed = JSON.parse(
        spawnSync(
          menuTool,
          [
            "menu",
            String(permissionsNow.data.pid),
            "Batch Fixture",
            "Stop using Batch Fixture",
          ],
          { encoding: "utf8" },
        ).stdout || "{}",
      );
      if (!pressed.ok) {
        await pending;
        return {
          blocked: `status menu could not be pressed: ${JSON.stringify(pressed).slice(0, 300)}`,
        };
      }
      const result = await pending;
      try {
        assert.equal(
          result.error?.code,
          "app_stopped_by_user",
          JSON.stringify(result.error),
        );
        assert.deepEqual(
          result.data.steps.map((step: Json) => step.status),
          ["dispatched", "failed", "not_executed"],
        );
        assert.equal((await readState()).count, start.count + 1);
      } finally {
        await call("turn_ended");
      }
      attempts.push({ attempt, error: result.error });
    }
    return { attempts };
  });

  await run(
    "wall time: one batch versus the same steps as single calls",
    async () => {
      const plan = (observation: Json) => {
        const increment = element(
          observation,
          "AXButton",
          "Increment",
        ).elementId;
        const noop = element(observation, "AXButton", "No-op").elementId;
        return [
          {
            tool: "macos_click",
            step: { type: "click", elementId: increment },
          },
          { tool: "macos_click", step: { type: "click", elementId: noop } },
          { tool: "macos_type_text", step: { type: "type_text", text: "abc" } },
          { tool: "macos_press_key", step: { type: "press_key", key: "left" } },
          {
            tool: "macos_click",
            step: { type: "click", elementId: increment },
          },
          { tool: "macos_click", step: { type: "click", elementId: noop } },
        ];
      };
      const rows: Record<string, unknown>[] = [];
      for (const settleMs of [undefined, 0] as const) {
        // Single calls: an agent must observe before each action (an action consumes its observation).
        await reset();
        let started = Date.now();
        const singleCalls: number[] = [];
        for (let index = 0; index < 6; index++) {
          const observation = await observe();
          const { tool, step } = plan(observation)[index];
          const { type: _type, ...args } = step as Record<string, unknown>;
          const result = await call(tool, {
            observationId: observation.observationId,
            ...args,
            ...(settleMs === undefined ? {} : { settleMs }),
          });
          ok(result, `${tool} single`);
          singleCalls.push(result.ms);
        }
        const singles = Date.now() - started;
        await reset();
        started = Date.now();
        const observation = await observe();
        const batch = await call("macos_batch", {
          app: app(),
          observationId: observation.observationId,
          steps: plan(observation).map((item) => item.step),
          ...(settleMs === undefined ? {} : { settleMs }),
        });
        ok(batch, "batch");
        const batched = Date.now() - started;
        rows.push({
          settleMs: settleMs ?? "default (1000 cap)",
          steps: 6,
          singleCallsWallMs: singles,
          singleMcpCalls: 12,
          singleActionMs: singleCalls,
          batchWallMs: batched,
          batchMcpCalls: 2,
          batchNativeMs: batch.data.elapsedMs,
          perStepMs: batch.data.steps.map((step: Json) => step.elapsedMs),
          speedup: Number((singles / batched).toFixed(2)),
        });
      }
      timings.push(...rows);
      return { rows };
    },
  );

  await run("a target resized in place is still pressed", async () => {
    await reset();
    const observation = await observe();
    const target = element(observation, "AXButton", "Target");
    const widened = Date.now();
    await command("widen_target");
    await eventually(
      readState,
      (value) => events(value, "target_widened", widened).length > 0,
      "target widened",
    );
    const result = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [{ type: "click", elementId: target.elementId }],
    });
    ok(result, "batch on the widened target");
    await eventually(
      readState,
      (value) =>
        events(value, "target_pressed", widened).length +
          events(value, "target_clicked", widened).length ===
        1,
      "the widened target pressed once",
    );
    return { observed: target.bounds };
  });

  await run("observing an app between windows waits for one", async () => {
    await reset();
    try {
      let before = Date.now();
      await command("hide_window", "1000");
      await eventually(
        readState,
        (value) => events(value, "window_hidden", before).length > 0,
        "window hidden",
      );
      const back = await call("macos_observe", {
        app: app(),
        includeScreenshot: true,
      });
      ok(back, "observe while the window comes back");
      assert.equal(
        back.images.length,
        1,
        JSON.stringify(back.data).slice(0, 400),
      );
      before = Date.now();
      await command("hide_window", "0");
      await eventually(
        readState,
        (value) => events(value, "window_hidden", before).length > 0,
        "window hidden for good",
      );
      // The fixture records the event when it orders the window out; the window server follows
      // asynchronously, and a capture in between still saw the window (gate of eadeafa).
      await eventually(
        async () =>
          (await call("macos_observe", { app: app(), limit: 5 })).data,
        (value) =>
          !((value?.windows ?? []) as { onScreen?: boolean }[]).some(
            (window) => window.onScreen,
          ),
        "the window is off screen for the worker",
      );
      const started = Date.now();
      const gone = await call("macos_observe", {
        app: app(),
        includeScreenshot: true,
      });
      ok(gone, "the tree alone");
      assert.equal(gone.images.length, 0);
      assert.equal(gone.data.screenshotSkipped?.code, "window_not_found");
      assert.ok(Date.now() - started >= 2500, "waited for a window");
      return { skipped: gone.data.screenshotSkipped };
    } finally {
      const shown = Date.now();
      await command("show_window");
      await eventually(
        readState,
        (value) => events(value, "window_shown", shown).length > 0,
        "window back",
      );
      await Bun.sleep(300);
    }
  });

  await run("js: getPixel reads the latest screenshot's pixels", async () => {
    await reset();
    const shotPath = resolve(dir, "pixel-shot.png");
    const pixelsPath = resolve(dir, "pixels.json");
    const shot = await call("js", {
      code: `var pixelApp = await cua.getApp(${JSON.stringify(bundleId)}); var pixelShot = await pixelApp.getScreenshot({ emit: false, format: "png" }); require("fs").writeFileSync(${JSON.stringify(shotPath)}, pixelShot);`,
    });
    ok(shot, "screenshot cell");
    const png = decodePng(await readFile(shotPath));
    const box = magentaBox(png);
    const cy = Math.round((box.minY + box.maxY) / 2);
    const points = [
      [Math.round((box.minX + box.maxX) / 2), cy],
      [Math.max(0, box.minX - 8), cy],
      [png.width - 1, png.height - 1],
    ];
    const read = await call("js", {
      code: `var found = []; for (const [x, y] of ${JSON.stringify(points)}) found.push(await pixelApp.getPixel(x, y)); var outside = ""; try { await pixelApp.getPixel(${png.width}, 0); } catch (error) { outside = String(error); } require("fs").writeFileSync(${JSON.stringify(pixelsPath)}, JSON.stringify({ found, outside }));`,
    });
    ok(read, "getPixel cell");
    const { found, outside } = JSON.parse(await readFile(pixelsPath, "utf8"));
    points.forEach(([x, y], index) => {
      const at = (y * png.width + x) * png.channels;
      const [r, g, b] = png.pixels.subarray(at, at + 3);
      assert.deepEqual(
        [found[index].r, found[index].g, found[index].b],
        [r, g, b],
        `pixel (${x}, ${y})`,
      );
      assert.match(found[index].hex, /^#[0-9a-f]{6}$/);
    });
    const target = found[0];
    assert.ok(target.r > 200 && target.g < 100 && target.b > 200, target.hex);
    assert.match(outside, /outside the \d+x\d+ screenshot/);
    return { points, found };
  });

  // Last: the worker remembers a Qt app for the life of its process.
  await run("a Qt app's no-effect click names the next route", async () => {
    await reset();
    const versions = resolve(dir, "QtCore.framework/Versions/5");
    await mkdir(versions, { recursive: true });
    await writeFile(resolve(versions, "QtCore"), new Uint8Array(4096));
    const mapped = Date.now();
    await command("qt_stand_in", resolve(versions, "QtCore"));
    await eventually(
      readState,
      (value) => events(value, "qt_stand_in", mapped).length > 0,
      "Qt stand-in mapped",
    );
    // An app found not to be Qt is checked again after 2 s (the No-op clicks above).
    await Bun.sleep(2100);
    let observation = await observe();
    const noop = element(observation, "AXButton", "No-op");
    const point = center(noop);
    const pressed = await call("macos_click", {
      observationId: observation.observationId,
      elementId: noop.elementId,
    });
    ok(pressed, "AXPress on No-op");
    assert.equal(pressed.data.effect.kind, "no_visible_change");
    assert.match(pressed.data.message, /is a Qt app/, pressed.data.message);
    const named = pressed.data.message.match(/x (-?\d+), y (-?\d+)\)/);
    assert.ok(named, pressed.data.message);
    assert.ok(
      Math.abs(Number(named[1]) - point.x) <= 1 &&
        Math.abs(Number(named[2]) - point.y) <= 1,
      `${named[0]} versus ${JSON.stringify(point)}`,
    );
    // The named point reaches the control; pointer input that changed nothing asks for a look.
    const before = Date.now();
    observation = await observe();
    const clicked = await call("macos_click", {
      observationId: observation.observationId,
      x: Number(named[1]),
      y: Number(named[2]),
    });
    ok(clicked, "coordinate click at the named point");
    assert.match(
      clicked.data.message,
      /look at a screenshot/,
      clicked.data.message,
    );
    await eventually(
      readState,
      (value) => events(value, "noop", before).length === 1,
      "the coordinate click pressed No-op once",
    );
    return { pressed: pressed.data.message, clicked: clicked.data.message };
  });

  // A test app taking the foreground fails; the user switching apps is only reported.
  cases.push({
    name: "user focus kept",
    status: "passed",
    ms: 0,
    details: {
      before: userFront,
      ...assertUserFocusKept(userFront, "batch E2E"),
    },
  });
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
  await command("quit").catch(() => {});
  await Bun.sleep(300);
  if (pid) {
    try {
      const commandLine = execFileSync(
        "ps",
        ["-p", String(pid), "-o", "command="],
        { encoding: "utf8" },
      );
      if (commandLine.includes(fixtureRoot)) process.kill(pid, "SIGTERM");
    } catch {}
  }
  if (client) {
    await call("turn_ended").catch(() => {});
    await client.close().catch(() => {});
  }
  try {
    const { queryWorker } = await import("../src/native.js");
    const socket = env.MACOS_COMPUTER_USE_SOCKET_PATH;
    await waitForConsentSettled(() => queryWorker("permissions", socket));
    await queryWorker("shutdown_if_idle", socket);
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
    skipped: cases.filter((item) => item.status === "skipped").length,
  };
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        counts,
        evidence:
          "Real MCP server, private signed worker daemon and own AppKit fixture recording delivered input; external input is OS-delivered from another process, not physical input",
        macOS: execFileSync("sw_vers", ["-productVersion"], {
          encoding: "utf8",
        }).trim(),
        timings,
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
