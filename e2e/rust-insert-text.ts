// Rust selected-text insertion E2E. Runs only in the SSD-backed test VM. It proves secure refusal,
// shared one-use authority across select/insert tools, Unicode insertion at a UTF-16 cursor,
// successor chaining, replay refusal and text-free telemetry.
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
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-insert-text-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Native Actions Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/native-actions-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.native-actions";
const inserted = " Ω🙂";
const expectedAfterFirst = "Keep Ω🙂 this text";
const expectedAfterSecond = "Keep Ω🙂! this text";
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
  focus: string;
};
type Element = {
  id: string;
  description?: string;
  value?: string;
  secure: boolean;
  selectedTextRange?: { location: number; length: number } | null;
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
const field = (elements: Element[] | undefined) =>
  elements?.find((element) => element.description === "Prefilled field");
const secureField = (elements: Element[] | undefined) =>
  elements?.find((element) => element.description === "Secret field");

const userFront = frontmostApp();
const client = new Client({ name: "rust-insert-text-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let selectionResult!: ActionResult;
let firstInsert!: ActionResult;
let secondInsert!: ActionResult;
let secureRefusal = "";
let replayText = "";
let stderr = "";
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState, "main"],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  await writeFile(`${fixtureState}.cmd`, "focus prefilled");
  const focusDeadline = Date.now() + 5_000;
  while ((await readState()).focus !== "prefilled") {
    if (Date.now() >= focusDeadline)
      throw new Error("fixture did not focus prefilled");
    await Bun.sleep(25);
  }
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-insert-text-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-insert-text",
      MACOS_COMPUTER_USE_TASK_ID: "selected-text-insertion",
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

  const insert = (observationId: string, elementId: string, text: string) =>
    client.callTool(
      {
        name: "mcu_rust_insert_text",
        arguments: {
          observation_id: observationId,
          element_id: elementId,
          text,
        },
      },
      { timeout: 30_000 },
    );

  const secureAttempt = await insert(
    observation.observationId,
    secureField(observation.elements)?.id ?? "",
    "must-not-land",
  );
  secureRefusal =
    secureAttempt.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(secureAttempt.isError, true, secureRefusal);
  assert.match(secureRefusal, /secure_field/);

  // The refusal leaves the observation valid for a safe selection in the other field.
  const select = await client.callTool(
    {
      name: "mcu_rust_select_text",
      arguments: {
        observation_id: observation.observationId,
        element_id: field(observation.elements)?.id ?? "",
        text: "Keep",
        selection: "cursor_after",
      },
    },
    { timeout: 30_000 },
  );
  const selectText =
    select.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(select.isError, false, selectText);
  selectionResult = JSON.parse(selectText) as ActionResult;
  assert.deepEqual(field(selectionResult.elements)?.selectedTextRange, {
    location: 4,
    length: 0,
  });

  const insertedOnce = await insert(
    selectionResult.observationId ?? "",
    field(selectionResult.elements)?.id ?? "",
    inserted,
  );
  const insertedOnceText =
    insertedOnce.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(insertedOnce.isError, false, insertedOnceText);
  firstInsert = JSON.parse(insertedOnceText) as ActionResult;
  assert.equal(firstInsert.action, "AXInsertText");
  assert.equal(firstInsert.effect?.kind, "changed");
  assert.equal(field(firstInsert.elements)?.value, expectedAfterFirst);
  assert.deepEqual(field(firstInsert.elements)?.selectedTextRange, {
    location: 8,
    length: 0,
  });

  const replay = await insert(
    selectionResult.observationId ?? "",
    field(selectionResult.elements)?.id ?? "",
    "replay-must-not-land",
  );
  replayText = replay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(replay.isError, true, replayText);
  assert.match(replayText, /stale_observation/);

  const insertedTwice = await insert(
    firstInsert.observationId ?? "",
    field(firstInsert.elements)?.id ?? "",
    "!",
  );
  const insertedTwiceText =
    insertedTwice.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(insertedTwice.isError, false, insertedTwiceText);
  secondInsert = JSON.parse(insertedTwiceText) as ActionResult;
  assert.equal(field(secondInsert.elements)?.value, expectedAfterSecond);
  assert.deepEqual(field(secondInsert.elements)?.selectedTextRange, {
    location: 9,
    length: 0,
  });

  const state = await eventually(
    (value) => value.prefilled === expectedAfterSecond,
    "fixture persisted both insertions",
  );
  assert.equal(state.secureUnchanged, true);
  assert.equal(state.active, false);
  assertUserFocusKept(userFront, "Rust insert text");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

const traceText = await readFile(traceFile, "utf8");
for (const forbidden of [inserted, expectedAfterFirst, expectedAfterSecond]) {
  assert.ok(!traceText.includes(forbidden), "telemetry excludes inserted text");
}
const trace = traceText
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const insertSpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    (event.fields as Record<string, unknown>)?.operation ===
      "engine.insert_text",
);
assert.equal(
  insertSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "success",
  ).length,
  2,
);
assert.equal(
  insertSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "refused",
  ).length,
  2,
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      observation,
      selectionResult,
      firstInsert,
      secondInsert,
      secureRefusal,
      replayText,
      fixture: await readState(),
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust insert text passed: ${artifact}`);
