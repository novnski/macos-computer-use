// First Rust physical-input E2E. A native fixture records the real per-process key events while
// the suite proves one-use authority, secure-focus refusal, own-event filtering and focus safety.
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
const artifact = resolve(root, `artifacts/rust-key-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const commandPath = `${fixtureState}.cmd`;
const fixtureDirectory = resolve(artifact, "Rust Key Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-key-fixture",
);
const injector = resolve(artifact, "external-input");
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-key";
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
    "e2e/RustKeyFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "inherit",
});
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Key Fixture</string><key>CFBundleExecutable</key><string>rust-key-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type KeyEvent = {
  kind: "key_down" | "key_up" | "flags_changed";
  keyCode: number;
  characters: string;
  active: boolean;
  flags: number;
};
type FixtureState = {
  pid: number;
  active: boolean;
  focus: "target" | "secure" | "other";
  events: KeyEvent[];
  secureUnchanged: boolean;
};
type Element = {
  id: string;
  identifier?: string;
  focused?: boolean;
  secure: boolean;
};
type Intervention = {
  generation: string;
  available: boolean;
  requiresRequery: boolean;
  quietRemainingMs: number;
};
type Observation = {
  observationId: string;
  app: { pid: number; active: boolean };
  intervention: Intervention;
  elements: Element[];
};
type KeyResult = {
  action: string;
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  intervention?: Intervention;
  elements?: Element[];
  effect?: { kind: string; settled: boolean; settleMs: number };
  postReadError?: string;
};
const assertNoAuthority = (result: KeyResult, label: string) => {
  assert.equal(result.dispatched, true, `${label}: dispatched`);
  assert.equal(
    result.requiresObservation,
    true,
    `${label}: fresh observe required`,
  );
  assert.equal(result.observationId, undefined, `${label}: no successor ID`);
  assert.equal(result.elements, undefined, `${label}: no successor rows`);
  assert.ok(result.effect, `${label}: effect reported`);
  assert.ok(
    result.effect.kind === "changed" || result.effect.kind === "unchanged",
    `${label}: classified effect`,
  );
  assert.equal(result.effect?.settled, false, `${label}: unsettled cap`);
  assert.equal(result.postReadError, undefined, `${label}: healthy read`);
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
const command = async (value: string, focus: FixtureState["focus"]) => {
  await writeFile(commandPath, value);
  return eventually(
    (state) => state.focus === focus,
    `fixture command ${value}`,
  );
};

const userFront = frontmostApp();
const client = new Client({ name: "rust-key-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let initial!: Observation;
let firstResult!: KeyResult;
let secondResult!: KeyResult;
let chordResult!: KeyResult;
let chordReleaseResult!: KeyResult;
let recoveryResult!: KeyResult;
let unsupportedRefusal = "";
let replayRefusal = "";
let interruptionRefusal = "";
let secureRefusal = "";
let stderr = "";
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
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
      MACOS_COMPUTER_USE_RUN_ID: "rust-key-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-key",
      MACOS_COMPUTER_USE_TASK_ID: "background-key",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observe = async (): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 80, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    const text = response.content.find((item) => item.type === "text")?.text;
    assert.equal(response.isError, false, text ?? "observe returned no text");
    return rustObservation<Observation>(response);
  };
  const press = (observationId: string, key: string, durationMs?: number) =>
    client.callTool(
      {
        name: "mcu_rust_press_key",
        arguments: {
          observation_id: observationId,
          key,
          ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
        },
      },
      { timeout: 30_000 },
    );

  initial = await observe();
  assert.equal(initial.app.pid, fixture.pid);
  assert.equal(initial.app.active, false);
  assert.equal(initial.intervention.available, true);
  assert.equal(initial.intervention.requiresRequery, false);
  assert.ok(
    initial.elements.some(
      (element) =>
        element.identifier === "rust.key.target" && element.focused === true,
    ),
    "the observed key target is focused",
  );

  const unsupported = await press(initial.observationId, "f13");
  unsupportedRefusal =
    unsupported.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(unsupported.isError, true, unsupportedRefusal);
  assert.match(unsupportedRefusal, /unsupported_key/);
  assert.deepEqual((await readState()).events, []);

  const first = await press(initial.observationId, "escape");
  const firstText =
    first.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(first.isError, false, firstText);
  firstResult = JSON.parse(firstText) as KeyResult;
  assert.equal(firstResult.action, "CGEventKeyPress");
  assertNoAuthority(firstResult, "Escape");
  assert.equal(firstResult.intervention?.requiresRequery, false);
  assert.equal(
    firstResult.intervention?.generation,
    initial.intervention.generation,
    "the server's own key events do not invalidate its monitor generation",
  );
  const firstState = await eventually(
    (state) => state.events.length === 2,
    "Escape down/up delivery",
  );
  assert.deepEqual(
    firstState.events.map((event) => [event.kind, event.keyCode, event.active]),
    [
      ["key_down", 53, false],
      ["key_up", 53, false],
    ],
  );

  const replay = await press(initial.observationId, "escape");
  replayRefusal =
    replay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(replay.isError, true, replayRefusal);
  assert.match(replayRefusal, /stale_observation/);
  await Bun.sleep(100);
  assert.equal((await readState()).events.length, 2, "replay sent no event");

  const secondObservation = await observe();
  const second = await press(secondObservation.observationId, "down");
  const secondText =
    second.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(second.isError, false, secondText);
  secondResult = JSON.parse(secondText) as KeyResult;
  assertNoAuthority(secondResult, "Down");
  assert.equal(secondResult.intervention?.requiresRequery, false);
  const secondState = await eventually(
    (state) => state.events.length === 4,
    "Down-arrow down/up delivery",
  );
  assert.deepEqual(
    secondState.events.slice(2).map((event) => [event.kind, event.keyCode]),
    [
      ["key_down", 125],
      ["key_up", 125],
    ],
  );

  const chordObservation = await observe();
  const chord = await press(chordObservation.observationId, "shift+down", 120);
  const chordText =
    chord.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(chord.isError, false, chordText);
  chordResult = JSON.parse(chordText) as KeyResult;
  assertNoAuthority(chordResult, "Shift+Down");
  const chordState = await eventually(
    (state) => state.events.length === 6,
    "Shift+Down chord delivery",
  );
  assert.deepEqual(
    chordState.events.slice(4).map((event) => [event.kind, event.keyCode]),
    [
      ["key_down", 125],
      ["key_up", 125],
    ],
  );
  assert.ok((chordState.events[4]?.flags ?? 0) & 0x0002_0000);
  assert.ok((chordState.events[5]?.flags ?? 0) & 0x0002_0000);
  const releaseObservation = await observe();
  const releaseProof = await press(releaseObservation.observationId, "escape");
  const releaseProofText =
    releaseProof.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(releaseProof.isError, false, releaseProofText);
  chordReleaseResult = JSON.parse(releaseProofText) as KeyResult;
  assertNoAuthority(chordReleaseResult, "post-chord Escape");
  const releaseProofState = await eventually(
    (state) => state.events.length === 8,
    "unmodified key after chord release",
  );
  assert.deepEqual(
    releaseProofState.events
      .slice(6)
      .map((event) => [event.kind, event.keyCode, event.flags]),
    [
      ["key_down", 53, 0],
      ["key_up", 53, 0],
    ],
  );

  const heldStarted = Date.now();
  const holdObservation = await observe();
  const held = press(holdObservation.observationId, "shift+space", 5_000);
  await eventually(
    (state) =>
      state.events
        .slice(8)
        .some((event) => event.kind === "key_down" && event.keyCode === 49),
    "held Space reached the fixture",
  );
  execFileSync(injector, [String(fixture.pid)]);
  const interrupted = await held;
  interruptionRefusal =
    interrupted.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(interrupted.isError, true, interruptionRefusal);
  assert.match(interruptionRefusal, /user_interaction_active/);
  assert.match(interruptionRefusal, /do not replay/);
  assert.ok(
    Date.now() - heldStarted < 3_000,
    "interrupted hold returned promptly",
  );
  const releasedState = await eventually((state) => {
    const own = state.events.slice(8).filter((event) => event.keyCode === 49);
    return own.some((event) => event.kind === "key_up" && event.keyCode === 49);
  }, "interrupted chord released Space");
  assert.deepEqual(
    releasedState.events
      .slice(8)
      .filter((event) => event.keyCode === 49)
      .map((event) => [event.kind, event.keyCode]),
    [
      ["key_down", 49],
      ["key_up", 49],
    ],
  );
  const interruptedReplay = await press(
    holdObservation.observationId,
    "escape",
  );
  const interruptedReplayText =
    interruptedReplay.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(interruptedReplay.isError, true, interruptedReplayText);
  assert.match(interruptedReplayText, /stale_observation/);
  assert.equal(
    (await readState()).events.length,
    releasedState.events.length,
    "interrupted replay sent no event",
  );

  await Bun.sleep(900);
  const recoveryObservation = await observe();
  assert.equal(recoveryObservation.intervention.requiresRequery, false);
  const recovered = await press(recoveryObservation.observationId, "escape");
  const recoveryText =
    recovered.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(recovered.isError, false, recoveryText);
  recoveryResult = JSON.parse(recoveryText) as KeyResult;
  assertNoAuthority(recoveryResult, "post-intervention Escape");
  const eventsBeforeSecure = (
    await eventually(
      (state) =>
        state.events.at(-1)?.kind === "key_up" &&
        state.events.at(-1)?.keyCode === 53 &&
        state.events.at(-1)?.flags === 0,
      "post-intervention recovery key",
    )
  ).events.length;

  await command("focus secure", "secure");
  const secureObservation = await observe();
  assert.ok(
    secureObservation.elements.some(
      (element) =>
        element.identifier === "rust.key.secure" &&
        element.focused === true &&
        element.secure,
    ),
    "secure field is the observed focus",
  );
  const secure = await press(secureObservation.observationId, "escape");
  secureRefusal =
    secure.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(secure.isError, true, secureRefusal);
  assert.match(secureRefusal, /secure_field/);
  const finalState = await readState();
  assert.equal(finalState.events.length, eventsBeforeSecure);
  assert.equal(finalState.secureUnchanged, true);
  assert.equal(finalState.active, false);
  assertUserFocusKept(userFront, "Rust background keys");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

const traceText = await readFile(traceFile, "utf8");
assert.doesNotMatch(traceText, /fixture-secret/);
const trace = traceText
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const keySpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    (event.fields as Record<string, unknown>)?.operation === "engine.press_key",
);
assert.equal(keySpans.length, 10);
assert.equal(
  keySpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "success",
  ).length,
  5,
);
assert.equal(
  keySpans.filter(
    (event) => (event.fields as Record<string, unknown>)?.outcome === "unknown",
  ).length,
  1,
  "the dispatched interrupted hold is explicitly non-replayable",
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      initial,
      unsupportedRefusal,
      firstResult,
      replayRefusal,
      secondResult,
      chordResult,
      chordReleaseResult,
      interruptionRefusal,
      recoveryResult,
      secureRefusal,
      fixture: await readState(),
      keySpans,
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust key passed: ${artifact}`);
