// VM-only RM-039C action benchmark. Runs one warmup and twenty recorded MCP calls for each
// deterministic native-fixture mode. All rows remain in result.json, including failed calls.
// Example: bun e2e/rust-action-bench.ts --role candidate --out artifacts/rust-action-perf-candidate
// To measure main with this branch's harness, use --checkout <clean main checkout> --role main.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { readyActionObservation } from "./rust-action-bench-readiness.js";
import { preparePerfRun } from "./rust-action-bench-setup.js";
import {
  actionPerfScenarios,
  actionPerfVersion,
  type PerfResult,
  type PerfSample,
  type ScenarioName,
  summarize,
} from "./rust-action-perf-gate.js";
import {
  eventually,
  processEnv,
  resultText,
} from "./rust-action-settle-helpers.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error(
    "rust-action-bench runs only in a verified VM via scripts/vm-e2e.ts",
  );

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? undefined : args[index + 1];
};
const role = flag("role") ?? "candidate";
if (role !== "main" && role !== "candidate")
  throw new Error("--role must be main or candidate");
const checkout = resolve(flag("checkout") ?? root);
const artifact = resolve(
  flag("out") ??
    resolve(root, `artifacts/rust-action-perf-${role}-${Date.now()}`),
);
const privateDir = resolve(artifact, "private");
const statePath = resolve(privateDir, "fixture-state.json");
const socketPath = resolve(privateDir, "engine.sock");
const readyPath = resolve(privateDir, "ready");
const stopPath = resolve(privateDir, "stop");
const fixtureDirectory = resolve(privateDir, "Rust Action Perf Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-action-perf-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-action-perf";
const { metadata, provenanceError } = await preparePerfRun(
  checkout,
  artifact,
  role,
);
const result: PerfResult = {
  version: actionPerfVersion,
  suite: "rust-action-perf",
  outcome: "blocked",
  createdAt: new Date().toISOString(),
  metadata,
  scenarios: [...actionPerfScenarios],
  samples: [],
  summary: {},
};
function report() {
  const lines = [
    `# Rust action performance (${result.outcome})`,
    "",
    `Commit: \`${metadata.git.commit}\` (${metadata.role}, ${metadata.git.branch}${metadata.git.dirty ? ", dirty" : ""})`,
    `VM: ${metadata.vm.id}, macOS ${metadata.vm.os} (${metadata.vm.build}), ${metadata.vm.arch}`,
    `Created: ${result.createdAt}`,
    `Build provenance: ${metadata.build.manifestPath} (version ${metadata.build.manifestVersion}, verified ${metadata.build.verified}, host build ${metadata.build.wallMs} ms)`,
    "",
    "One warmup and twenty measured actions per scenario. Timings are milliseconds; p50/p95 use nearest rank.",
    "A passing run proves sample integrity. Compare it with a fresh main run using rust-action-perf-gate.ts for speed budgets.",
    "",
    "| Scenario | Valid measured | Wall p50/p95/max | Dispatch p50/p95/max | Settle p50/p95/max |",
    "| --- | ---: | --- | --- | --- |",
  ];
  const format = (value: { p50: number; p95: number; max: number } | null) =>
    value ? `${value.p50}/${value.p95}/${value.max}` : "unavailable";
  for (const scenario of result.scenarios) {
    const rows = result.samples.filter(
      (row) => row.scenario === scenario && !row.warmup,
    );
    const summary = result.summary[scenario];
    lines.push(
      `| ${scenario} | ${rows.filter((row) => row.ok).length}/20 | ${format(summary?.wallMs ?? null)} | ${format(summary?.dispatchMs ?? null)} | ${format(summary?.settleMs ?? null)} |`,
    );
  }
  if (result.failure) lines.push("", `Failure: ${result.failure}`);
  const failed = result.samples.filter((row) => !row.ok);
  if (failed.length) {
    lines.push("", "## Failed samples", "");
    for (const row of failed)
      lines.push(
        `- ${row.scenario} #${row.iteration}${row.warmup ? " (warmup)" : ""}: ${row.error ?? "missing result"}`,
      );
  }
  lines.push(
    "",
    "Full timings, outcomes, fixture generations and delivery are in result.json.",
    "",
  );
  return lines.join("\n");
}
async function persist() {
  result.summary = summarize(result.samples, result.scenarios);
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  await writeFile(resolve(artifact, "report.md"), report());
}
await persist();

type FixtureState = {
  pid: number;
  active: boolean;
  mode: string;
  commandSerial: number;
  generation: number;
  visibleGeneration: number;
  events: string[];
  successorReads: number;
  readPasses: number;
  hungReads: number;
  hungCompleted: number;
  hungDurationMs: number;
};
type Observation = {
  observationId: string;
  elements: { identifier?: string; value?: string; text?: string }[];
};
type Action = {
  dispatched?: boolean;
  requiresObservation?: boolean;
  observationId?: string;
  postReadError?: string | null;
  elapsedMs?: number;
  elements?: Observation["elements"];
  effect?: { kind?: string; settled?: boolean; settleMs?: number };
};
const validTiming = (value: number | null) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
let fixture: BackgroundApp | undefined;
let host: ChildProcessWithoutNullStreams | undefined;
let client: Client | undefined;
let stderr = "";
let failure: unknown;
const userFront = frontmostApp();
try {
  if (!metadata.build.verified)
    throw new Error(
      `selected checkout Rust build manifest invalid: ${provenanceError ?? "unknown mismatch"}`,
    );
  await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/RustActionPerfFixture.swift",
      "-o",
      fixtureBinary,
    ],
    { cwd: root, stdio: "pipe" },
  );
  await writeFile(
    resolve(fixtureDirectory, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Action Performance Fixture</string><key>CFBundleExecutable</key><string>rust-action-perf-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(fixtureDirectory);
  fixture = await launchInBackground(fixtureDirectory, [statePath], async () =>
    existsSync(statePath) ? (await readState()).pid : undefined,
  );
  host = spawn(resolve(checkout, "dist/mcu-app"), ["--engine-host"], {
    cwd: checkout,
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_READY_FILE: readyPath,
      MACOS_COMPUTER_USE_STOP_FILE: stopPath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  host.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "engine host readiness",
  );
  client = new Client({ name: "rust-action-perf-e2e", version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(checkout, "dist/mcu-server"),
    stderr: "pipe",
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "rust-action-perf-session",
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-action-perf",
      MACOS_COMPUTER_USE_SUITE: "rust-action-perf",
      MACOS_COMPUTER_USE_TASK_ID: "sample",
      MACOS_COMPUTER_USE_EPISODE_ID: role,
    },
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const connectedClient = client;
  assert.ok(host.pid && fixture.pid);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable VM foreground",
  );

  const observe = async () => {
    const response = await connectedClient.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 40, max_depth: 8 },
      },
      { timeout: 10_000 },
    );
    if (response.isError) throw new Error(resultText(response));
    return rustObservation<Observation>(response);
  };
  const setMode = async (mode: ScenarioName) => {
    const before = await readState();
    await writeFile(`${statePath}.cmd`, `${mode}\n`);
    return eventually(
      readState,
      (state) =>
        state.mode === mode && state.commandSerial === before.commandSerial + 1,
      `fixture mode ${mode}`,
      3_000,
    );
  };
  const sample = async (
    scenario: ScenarioName,
    iteration: number,
  ): Promise<PerfSample> => {
    let beforeState: FixtureState | undefined;
    const row: PerfSample = {
      scenario,
      iteration,
      warmup: iteration === 0,
      ok: false,
      wallMs: null,
      dispatchMs: null,
      settleMs: null,
      effectKind: null,
      effectSettled: null,
      requiresObservation: null,
      hasAuthority: false,
      postReadError: null,
      outcome: "failed",
      fixture: {
        mode: scenario,
        generationBefore: null,
        generationAfter: null,
        visibleGeneration: null,
        delivery: [],
        exactlyOnce: false,
        successorReads: null,
        readPasses: null,
        hungReads: null,
        hungCompleted: null,
        hungDurationMs: null,
      },
    };
    try {
      await setMode(scenario);
      const ready = await readyActionObservation(
        observe,
        readState,
        scenario,
        iteration,
      );
      const before = ready.state;
      beforeState = before;
      row.fixture.generationBefore = before.generation;
      const start = performance.now();
      let response: Awaited<ReturnType<Client["callTool"]>>;
      try {
        response = await connectedClient.callTool(
          {
            name: "mcu_rust_press_key",
            arguments: {
              observation_id: ready.observationId,
              key: "escape",
            },
          },
          { timeout: 10_000 },
        );
      } finally {
        row.wallMs = Math.round((performance.now() - start) * 10) / 10;
      }
      const text = resultText(response);
      if (response.isError)
        throw new Error(`MCP action error: ${text.slice(0, 300)}`);
      const action = JSON.parse(text) as Action;
      row.dispatchMs =
        typeof action.elapsedMs === "number" ? action.elapsedMs : null;
      row.settleMs =
        typeof action.effect?.settleMs === "number"
          ? action.effect.settleMs
          : null;
      row.effectKind = action.effect?.kind ?? null;
      row.effectSettled = action.effect?.settled ?? null;
      row.requiresObservation = action.requiresObservation ?? null;
      row.hasAuthority =
        action.requiresObservation === false &&
        typeof action.observationId === "string" &&
        action.observationId.length > 0 &&
        Array.isArray(action.elements);
      row.postReadError = action.postReadError ?? null;
      let after = await eventually(
        readState,
        (state) =>
          state.generation >= before.generation + 1 &&
          state.events.length >= before.events.length + 2,
        "fixture physical delivery",
        2_000,
      );
      if (scenario === "hung-first" || scenario === "hung-later")
        after = await eventually(
          readState,
          (state) =>
            state.generation === before.generation + 1 &&
            state.hungCompleted === 1,
          "fixture slow AX read recovery",
          5_000,
        );
      row.fixture.generationAfter = after.generation;
      row.fixture.visibleGeneration = after.visibleGeneration;
      row.fixture.delivery = after.events.slice(before.events.length);
      row.fixture.exactlyOnce =
        after.generation === before.generation + 1 &&
        JSON.stringify(row.fixture.delivery) ===
          JSON.stringify(["key_down", "key_up"]);
      row.fixture.successorReads = after.successorReads;
      row.fixture.readPasses = after.readPasses;
      row.fixture.hungReads = after.hungReads;
      row.fixture.hungCompleted = after.hungCompleted;
      row.fixture.hungDurationMs = after.hungDurationMs;
      assert.equal(action.dispatched, true);
      assert.ok(
        validTiming(row.wallMs),
        "MCP wall timing is finite and nonnegative",
      );
      assert.ok(
        validTiming(row.dispatchMs),
        "dispatch timing is finite and nonnegative",
      );
      assert.equal(
        row.fixture.exactlyOnce,
        true,
        "one native key down/up and one generation",
      );
      if (scenario === "immediate" || scenario === "delayed") {
        assert.equal(action.requiresObservation, false);
        assert.equal(row.hasAuthority, true);
        assert.equal(row.postReadError, null);
        assert.equal(row.effectKind, "changed");
        assert.equal(row.effectSettled, true);
        assert.ok(
          validTiming(row.settleMs),
          "settle timing is finite and nonnegative",
        );
        assert.equal(after.visibleGeneration, after.generation);
        const visible = action.elements?.find(
          (item) => item.identifier === "rust.action-perf.generation",
        );
        assert.equal(
          visible?.text ?? visible?.value,
          `Generation: ${after.generation}`,
        );
      } else if (scenario === "unchanged") {
        assert.equal(after.visibleGeneration, before.visibleGeneration);
        assert.ok(
          validTiming(row.settleMs),
          "settle timing is finite and nonnegative",
        );
        if (role === "candidate") {
          assert.equal(action.requiresObservation, true);
          assert.equal(row.hasAuthority, false);
          assert.equal(action.observationId, undefined);
          assert.equal(action.elements, undefined);
          assert.equal(row.postReadError, null);
          assert.ok(action.effect, "cap returned an effect diagnostic");
          assert.ok(
            row.effectKind === "changed" || row.effectKind === "unchanged",
            "cap effect kind is changed or unchanged",
          );
          assert.equal(row.effectSettled, false);
        }
      } else {
        assert.equal(after.visibleGeneration, before.visibleGeneration);
        assert.equal(after.hungReads, 1);
        assert.equal(after.hungCompleted, 1);
        assert.ok(
          after.hungDurationMs >= 1_700,
          "AX stall exceeded strict deadline",
        );
        if (scenario === "hung-later")
          assert.ok(
            after.readPasses >= 2,
            "second successor read was exercised",
          );
        if (role === "candidate") {
          assert.equal(action.requiresObservation, true);
          assert.equal(row.hasAuthority, false);
          assert.equal(action.observationId, undefined);
          assert.equal(action.elements, undefined);
          assert.equal(action.effect, undefined);
          assert.ok(row.postReadError, "unhealthy successor error code");
          assert.equal(row.settleMs, null);
        }
      }
      row.ok = true;
      row.outcome = "passed";
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
      const after = await readState().catch(() => undefined);
      if (after) {
        row.fixture.generationAfter = after.generation;
        row.fixture.visibleGeneration = after.visibleGeneration;
        if (beforeState) {
          row.fixture.delivery = after.events.slice(beforeState.events.length);
          row.fixture.exactlyOnce =
            after.generation === beforeState.generation + 1 &&
            JSON.stringify(row.fixture.delivery) ===
              JSON.stringify(["key_down", "key_up"]);
        }
        row.fixture.successorReads = after.successorReads;
        row.fixture.readPasses = after.readPasses;
        row.fixture.hungReads = after.hungReads;
        row.fixture.hungCompleted = after.hungCompleted;
        row.fixture.hungDurationMs = after.hungDurationMs;
      }
    }
    return row;
  };
  let aborted = false;
  for (const scenario of result.scenarios) {
    for (let iteration = 0; iteration <= 20; iteration++) {
      const row = aborted
        ? {
            scenario,
            iteration,
            warmup: iteration === 0,
            ok: false,
            wallMs: null,
            dispatchMs: null,
            settleMs: null,
            effectKind: null,
            effectSettled: null,
            requiresObservation: null,
            hasAuthority: false,
            postReadError: null,
            outcome: "failed" as const,
            fixture: {
              mode: scenario,
              generationBefore: null,
              generationAfter: null,
              visibleGeneration: null,
              delivery: [],
              exactlyOnce: false,
              successorReads: null,
              readPasses: null,
              hungReads: null,
              hungCompleted: null,
              hungDurationMs: null,
            },
            error: "not run after an uncertain action result",
          }
        : await sample(scenario, iteration);
      result.samples.push(row);
      await persist();
      if (!row.ok) aborted = true;
    }
  }
  assertUserFocusKept(userFront, "Rust action performance");
  assert.equal(stderr, "", "native host or server stderr");
} catch (error) {
  failure = error;
} finally {
  await client?.close().catch(() => {});
  if (host && host.exitCode === null) {
    await writeFile(stopPath, "stop\n").catch(() => {});
    await eventually(
      async () => host?.exitCode,
      (code) => code !== null,
      "engine host exit",
      5_000,
    ).catch(() => host?.kill("SIGTERM"));
  }
  fixture?.kill();
  await fixture?.exited;
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}
if (!failure && host?.exitCode !== 0)
  failure = new Error(`engine host exit: ${host?.exitCode}`);
if (!failure && existsSync(socketPath))
  failure = new Error("engine host left socket behind");
if (!failure && result.samples.some((row) => !row.ok))
  failure = new Error("one or more samples failed");
if (!failure && result.samples.length !== result.scenarios.length * 21)
  failure = new Error("missing benchmark samples");
result.outcome = !metadata.build.verified
  ? "blocked"
  : failure
    ? "failed"
    : "passed";
result.failure = failure ? String(failure) : undefined;
await persist();
console.log(
  JSON.stringify({
    outcome: result.outcome,
    artifact,
    samples: result.samples.length,
    failure: result.failure,
  }),
);
if (failure) process.exitCode = 1;
