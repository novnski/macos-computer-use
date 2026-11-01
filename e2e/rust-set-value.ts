// Probe regression plus production public AXValue E2Es. Runs only in the test VM against the existing
// Native Actions Fixture. A secure-field refusal must send nothing and leave the same observation
// usable for a plain field; the fixture independently proves what changed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { productionPaths } from "./rust-set-value-public.js";
import { signForTests } from "./sign.js";

assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "run via the VM workflow",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-set-value-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Native Actions Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/native-actions-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.native-actions";
const replacement = "Rust value Ω🙂";
const refusedSecret = "must-not-land";
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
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
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Native Actions Fixture</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = {
  pid: number;
  active: boolean;
  prefilled: string;
  secureUnchanged: boolean;
};
type Element = {
  id: string;
  role?: string;
  subrole?: string;
  description?: string;
  value?: string;
  secure: boolean;
};
type Observation = { observationId: string; elements: Element[] };
type ActionResult = {
  action: string;
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  elements?: Element[];
  effect?: { kind: "changed" | "unchanged"; changedElements: number };
  elapsedMs: number;
};

const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
async function eventually(
  test: (state: FixtureState) => boolean,
  label: string,
): Promise<FixtureState> {
  const deadline = Date.now() + 5_000;
  let state = await readState();
  while (Date.now() < deadline) {
    if (test(state)) return state;
    await Bun.sleep(25);
    state = await readState();
  }
  throw new Error(`${label}: ${JSON.stringify(state)}`);
}

const userFront = frontmostApp();
const client = new Client({ name: "rust-set-value-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let setResult!: ActionResult;
let secureRefusal = "";
let replayText = "";
let stderr = "";
let traceEvents = 0;
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState, "main"],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-set-value-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-set-value",
      MACOS_COMPUTER_USE_TASK_ID: "secure-set-value-guard",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observed = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 300, max_depth: 12 },
    },
    { timeout: 30_000 },
  );
  const observedText =
    observed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(observed.isError, false, observedText);
  observation = rustObservation<Observation>(observed);
  const prefilled = observation.elements.find(
    (element) => element.description === "Prefilled field",
  );
  const secure = observation.elements.find(
    (element) => element.description === "Secret field",
  );
  assert.equal(prefilled?.value, "Keep this text");
  assert.equal(prefilled?.secure, false);
  assert.equal(secure?.subrole, "AXSecureTextField");
  assert.equal(secure?.value, "[REDACTED]");

  const setValue = (observationId: string, elementId: string, text: string) =>
    client.callTool(
      {
        name: "mcu_rust_set_value",
        arguments: {
          observation_id: observationId,
          element_id: elementId,
          text,
        },
      },
      { timeout: 30_000 },
    );

  const secureAttempt = await setValue(
    observation.observationId,
    secure?.id ?? "",
    refusedSecret,
  );
  secureRefusal =
    secureAttempt.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(secureAttempt.isError, true, secureRefusal);
  assert.match(secureRefusal, /secure_field/);
  assert.equal((await readState()).secureUnchanged, true);

  // The secure refusal happened before dispatch, so the same observation still authorizes a safe
  // field. This also covers controls whose identity comes from description + frame, without AXIdentifier.
  const set = await setValue(
    observation.observationId,
    prefilled?.id ?? "",
    replacement,
  );
  const setText = set.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(set.isError, false, setText);
  setResult = JSON.parse(setText) as ActionResult;
  assert.equal(setResult.action, "AXSetValue");
  assert.equal(setResult.dispatched, true);
  assert.equal(setResult.requiresObservation, false);
  assert.equal(setResult.effect?.kind, "changed");
  assert.equal(
    setResult.elements?.find(
      (element) => element.description === "Prefilled field",
    )?.value,
    replacement,
  );
  const changed = await eventually(
    (state) => state.prefilled === replacement,
    "fixture received AXValue",
  );
  assert.equal(changed.secureUnchanged, true);
  assert.equal(changed.active, false);

  const replay = await setValue(
    observation.observationId,
    prefilled?.id ?? "",
    "replay-must-not-land",
  );
  replayText = replay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(replay.isError, true, replayText);
  assert.match(replayText, /stale_observation/);
  assert.equal((await readState()).prefilled, replacement);
  assertUserFocusKept(userFront, "Rust set value");
  await client.close();
  const traceText = await readFile(traceFile, "utf8");
  assert.ok(
    !traceText.includes(replacement),
    "telemetry excludes the replacement value",
  );
  assert.ok(
    !traceText.includes(refusedSecret),
    "telemetry excludes the refused secure value",
  );
  const trace = traceText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const setSpans = trace.filter(
    (event) =>
      event.event === "span_end" &&
      (event.fields as Record<string, unknown>)?.operation ===
        "engine.set_value",
  );
  assert.equal(
    setSpans.filter(
      (event) =>
        (event.fields as Record<string, unknown>)?.outcome === "success",
    ).length,
    1,
  );
  assert.equal(
    setSpans.filter(
      (event) =>
        (event.fields as Record<string, unknown>)?.outcome === "refused",
    ).length,
    2,
  );
  traceEvents = trace.length;
  assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
  await writeFile(
    resolve(artifact, "probe-result.json"),
    JSON.stringify({
      outcome: "passed",
      scope: "migration-probe",
      traceEvents,
    }),
  );
  await productionPaths({
    root,
    artifact,
    privateDirectory,
    readState,
    eventually,
    userFront,
    refusedSecret,
  });
} finally {
  try {
    await writeFile(
      resolve(artifact, "probe-partial.json"),
      JSON.stringify({
        scope: "migration-probe",
        observation,
        setResult,
        secureRefusal,
        replayText,
        fixture: await readState().catch(() => undefined),
      }),
    );
  } finally {
    await client.close().catch(() => {});
    fixture?.kill();
    await Promise.race([
      fixture?.exited ?? Promise.resolve(),
      new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
    ]);
  }
}

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      coverage: { probe: "passed", production: "see public-result.json" },
      fixturePid: fixture?.pid,
      observation,
      secureRefusal,
      setResult,
      replayText,
      fixture: await readState(),
      traceEvents,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust set value passed: ${artifact}`);
