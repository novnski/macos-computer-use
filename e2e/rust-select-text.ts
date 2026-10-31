// Rust selected-text mutation E2E. Runs only in the SSD-backed test VM and proves secure refusal,
// same-token safe continuation, UTF-16 range math, context disambiguation, successor state and
// no-replay behavior against the existing Native Actions Fixture.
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
const artifact = resolve(root, `artifacts/rust-select-text-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Native Actions Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/native-actions-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.native-actions";
const unicodeValue = "A🙂B🙂C";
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
  role?: string;
  subrole?: string;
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
const field = (elements: Element[] | undefined) =>
  elements?.find((element) => element.description === "Prefilled field");
const secureField = (elements: Element[] | undefined) =>
  elements?.find((element) => element.description === "Secret field");

const userFront = frontmostApp();
const client = new Client({ name: "rust-select-text-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let observation!: Observation;
let setResult!: ActionResult;
let selectedB!: ActionResult;
let selectedEmoji!: ActionResult;
let secureRefusal = "";
let ambiguousRefusal = "";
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-select-text-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-select-text",
      MACOS_COMPUTER_USE_TASK_ID: "utf16-selection",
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
  assert.equal(secureField(observation.elements)?.secure, true);

  const select = (
    observationId: string,
    elementId: string,
    text: string,
    prefix?: string,
    suffix?: string,
    selection: "text" | "cursor_before" | "cursor_after" = "text",
  ) =>
    client.callTool(
      {
        name: "mcu_rust_select_text",
        arguments: {
          observation_id: observationId,
          element_id: elementId,
          text,
          prefix,
          suffix,
          selection,
        },
      },
      { timeout: 30_000 },
    );

  const secureAttempt = await select(
    observation.observationId,
    secureField(observation.elements)?.id ?? "",
    "anything",
  );
  secureRefusal =
    secureAttempt.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(secureAttempt.isError, true, secureRefusal);
  assert.match(secureRefusal, /secure_field/);

  // The secure refusal leaves authority valid. Use it to install Unicode content that exercises
  // UTF-16 offsets (each emoji is one Rust char but two AX range units).
  const set = await client.callTool(
    {
      name: "mcu_rust_set_value",
      arguments: {
        observation_id: observation.observationId,
        element_id: field(observation.elements)?.id ?? "",
        text: unicodeValue,
      },
    },
    { timeout: 30_000 },
  );
  const setText = set.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(set.isError, false, setText);
  setResult = JSON.parse(setText) as ActionResult;
  assert.equal(field(setResult.elements)?.value, unicodeValue);

  const selectB = await select(
    setResult.observationId ?? "",
    field(setResult.elements)?.id ?? "",
    "B",
    "A🙂",
    "🙂C",
  );
  const selectBText =
    selectB.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(selectB.isError, false, selectBText);
  selectedB = JSON.parse(selectBText) as ActionResult;
  assert.equal(selectedB.action, "AXSelectText");
  assert.equal(selectedB.effect?.kind, "changed");
  assert.deepEqual(field(selectedB.elements)?.selectedTextRange, {
    location: 3,
    length: 1,
  });

  const replay = await select(
    setResult.observationId ?? "",
    field(setResult.elements)?.id ?? "",
    "B",
  );
  replayText = replay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(replay.isError, true, replayText);
  assert.match(replayText, /stale_observation/);

  // Without context either emoji is a match. The refusal sends nothing and leaves this successor
  // usable for the disambiguated selection of the first emoji.
  const ambiguous = await select(
    selectedB.observationId ?? "",
    field(selectedB.elements)?.id ?? "",
    "🙂",
  );
  ambiguousRefusal =
    ambiguous.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(ambiguous.isError, true, ambiguousRefusal);
  assert.match(ambiguousRefusal, /ambiguous_text/);

  const selectEmoji = await select(
    selectedB.observationId ?? "",
    field(selectedB.elements)?.id ?? "",
    "🙂",
    "A",
    "B🙂C",
  );
  const selectEmojiText =
    selectEmoji.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(selectEmoji.isError, false, selectEmojiText);
  selectedEmoji = JSON.parse(selectEmojiText) as ActionResult;
  assert.deepEqual(field(selectedEmoji.elements)?.selectedTextRange, {
    location: 1,
    length: 2,
  });

  const state = await readState();
  assert.equal(state.prefilled, unicodeValue);
  assert.equal(state.secureUnchanged, true);
  assert.equal(state.active, false);
  assertUserFocusKept(userFront, "Rust selected text");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

const traceText = await readFile(traceFile, "utf8");
assert.ok(
  !traceText.includes(unicodeValue),
  "telemetry excludes selected field content",
);
const trace = traceText
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const selectSpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    (event.fields as Record<string, unknown>)?.operation ===
      "engine.select_text",
);
assert.equal(
  selectSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "success",
  ).length,
  2,
);
assert.equal(
  selectSpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "refused",
  ).length,
  3,
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      observation,
      setResult,
      selectedB,
      selectedEmoji,
      secureRefusal,
      ambiguousRefusal,
      replayText,
      fixture: await readState(),
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust select text passed: ${artifact}`);
