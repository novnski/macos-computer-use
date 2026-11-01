import { phase1 } from "./batch-phase-01.js";
import { phase2 } from "./batch-phase-02.js";
import {
  bundleId,
  cancelWaitMs,
  center,
  countLabel,
  decodePng,
  element,
  events,
  eventually,
  magentaBox,
  nextStepMs,
  ok,
} from "./batch-support.js";

export {
  bundleId,
  cancelWaitMs,
  center,
  countLabel,
  decodePng,
  element,
  events,
  eventually,
  magentaBox,
  nextStepMs,
  ok,
};

import type {
  CaseRecord,
  FixtureState,
  Json,
  Result,
} from "./batch-support.js";

export type { CaseRecord, FixtureState, Json, Result };

// macos_batch, action effects and expectations E2E (docs/features/batch.md). Drives the real MCP
// server and a private signed worker daemon against an own fixture (e2e/BatchFixture.swift) that
// records what every control received, so delivery is checked independently of the worker. Runs in
// the background only: the user's frontmost app and pointer must not change.
// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/batch.ts
// Flags: --only=<case text> runs matching cases (outcome "partial").
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import {
  type PassiveCaptureStatus,
  passiveCaptureSnapshot,
} from "./perception-consent-snapshot.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker, waitForConsentSettled } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(root, `artifacts/batch-${Date.now()}`);
await mkdir(dir, { recursive: true });
export const only = process.argv
  .find((item) => item.startsWith("--only="))
  ?.slice(7);
export const userFront = frontmostApp();
// A private daemon (own socket and launch lock) keeps this suite off the shared worker.
export const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.

export const cases: CaseRecord[] = [];
export const timings: Record<string, unknown>[] = [];

// Fixture bundle.
export const fixtureRoot = resolve(root, "build/batch-fixture");
await mkdir(fixtureRoot, { recursive: true });
export const binary = resolve(fixtureRoot, "batch-fixture");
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
export const bundle = resolve(fixtureRoot, "BatchFixture.app");

await mkdir(resolve(bundle, "Contents/MacOS"), { recursive: true });
await writeFile(
  resolve(bundle, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
);
execFileSync("cp", [binary, resolve(bundle, "Contents/MacOS/batch-fixture")]);
// OS-delivered input from another process (not physical input), as in e2e/intervention.ts.
export const injector = resolve(dir, "external-input");
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "pipe",
});
export const menuTool = resolve(dir, "menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuTool], {
  cwd: root,
  stdio: "pipe",
});

export let client!: Client;
export async function connect(name: string) {
  const next = new Client({ name, version: "0.1.0" });
  await next.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", env),
      stderr: "pipe",
    }),
  );
  return next;
}
const capturePermissionDiagnostics: {
  operation: string;
  before: PassiveCaptureStatus | null;
  after: PassiveCaptureStatus | null;
}[] = [];
const captureEngineSocket =
  env.MACOS_COMPUTER_USE_ENGINE_SOCKET ??
  `${env.MACOS_COMPUTER_USE_SOCKET_PATH}.engine`;
export async function call(
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Result> {
  const captureBearing =
    name === "macos_screenshot" ||
    (name === "macos_batch" &&
      (Boolean(args.finalCapture) ||
        (Array.isArray(args.steps) &&
          args.steps.some(
            (step) =>
              step &&
              typeof step === "object" &&
              "type" in step &&
              step.type === "capture",
          ))));
  const before =
    captureBearing &&
    capturePermissionDiagnostics.length === 0 &&
    !signal?.aborted
      ? await passiveCaptureSnapshot(captureEngineSocket)
      : undefined;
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
    uri?: string;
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
  if (!parsed) {
    const link = content.find(
      (item) => item.type === "resource_link" && item.uri,
    );
    if (link?.uri) {
      const resource = await client.readResource({ uri: link.uri });
      const whole = resource.contents.find((item) => "text" in item);
      if (whole && "text" in whole) parsed = JSON.parse(whole.text);
    }
  }
  const consentRefused =
    parsed?.error?.code === "screen_recording_consent_required" ||
    parsed?.data?.error?.code === "screen_recording_consent_required" ||
    parsed?.data?.finalCapture?.error?.code ===
      "screen_recording_consent_required" ||
    (Array.isArray(parsed?.data?.steps) &&
      parsed.data.steps.some(
        (step: Json) =>
          step.error?.code === "screen_recording_consent_required",
      ));
  if (before !== undefined && consentRefused) {
    const after = await passiveCaptureSnapshot(captureEngineSocket);
    capturePermissionDiagnostics.push({ operation: name, before, after });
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
    content,
  };
}

// Fixture state and commands.
export const state = resolve(dir, "fixture.json");

export const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(state, "utf8"));
export let sequence = 0;
export async function command(...parts: string[]) {
  const temporary = resolve(dir, `tmp-${++sequence}`);
  await writeFile(temporary, parts.join("\t"));
  await rename(temporary, `${state}.cmd.${sequence}`);
}

export async function reset() {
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

// Observation helpers.
export let pid = 0;
export const app = () => String(pid);
/** An observation that authorizes an action: after external input, wait out the quiet period first. */
export async function observe(extra: Record<string, unknown> = {}) {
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

/** A window screenshot's validated metadata from the normalized response. */
export async function windowShot() {
  // Small enough that the window's screen points lie beyond the image's pixels.
  const shot = await call("macos_screenshot", {
    app: app(),
    maxLongEdge: 400,
  });
  ok(shot, "screenshot");
  const metadata = shot.data as {
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  };
  assert.equal(
    typeof metadata.captureId,
    "string",
    "screenshot captureId is present",
  );
  assert.match(
    metadata.captureId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  assert.ok(Number.isInteger(metadata.pixelWidth) && metadata.pixelWidth > 0);
  assert.ok(Number.isInteger(metadata.pixelHeight) && metadata.pixelHeight > 0);
  assert.ok(
    metadata.bounds &&
      [
        metadata.bounds.x,
        metadata.bounds.y,
        metadata.bounds.width,
        metadata.bounds.height,
      ].every(Number.isFinite),
  );
  assert.ok(metadata.bounds.width > 0 && metadata.bounds.height > 0);
  assert.equal(shot.images.length, 1, "screenshot includes one real image");
  const png = Buffer.from(shot.images[0].data, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), metadata.pixelWidth);
  assert.equal(png.readUInt32BE(20), metadata.pixelHeight);
  return metadata;
}
/** The wait step a cancellation case interrupts: long enough to cancel inside it, short enough
 * that proving the next step never ran costs little. */

/** Past the wait's end, the time an uncancelled next step would need to show: the first step's
 * light effect check and the click itself (batch steps take no settle, docs/features/batch.md). */

/** Hardware pointer and frontmost app, read passively from the worker and LaunchServices. */
export async function userState() {
  const permissions = await call("macos_permissions");
  return {
    pointer: permissions.data.hardwarePointer,
    frontmostPid: permissions.data.frontmostPid,
    idle: Number(permissions.data.secondsSinceUserPointerMove),
  };
}

export async function run(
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

export async function writeImage(name: string, data: string) {
  await writeFile(resolve(dir, name), Buffer.from(data, "base64"));
}

export let outcome = "failed";
try {
  await phase1({
    root,
    env,
    get client() {
      return client;
    },
    set client(value) {
      client = value;
    },
    connect,
    call,
    cases,
    bundle,
    state,
    dir,
    readState,
    get pid() {
      return pid;
    },
    set pid(value) {
      pid = value;
    },
    run,
    reset,
    observe,
    app,
    writeImage,
    command,
  });
  await phase2({
    run,
    reset,
    readState,
    observe,
    windowShot,
    call,
    connect,
    app,
    get client() {
      return client;
    },
    set client(value) {
      client = value;
    },
    injector,
    get pid() {
      return pid;
    },
    set pid(value) {
      pid = value;
    },
    dir,
    bundle,
    env,
    root,
    menuTool,
    timings,
    command,
    cases,
    userFront,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    only,
  });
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
        capturePermissionDiagnostics,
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
