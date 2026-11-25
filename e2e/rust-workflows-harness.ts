import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { actionLockAvailable } from "./action-lock.js";
import {
  assertUserFocusKept,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  eventually,
  type Observation,
  processEnv,
  resultText,
  type ToolResponse,
} from "./rust-action-settle-helpers.js";
import {
  harnessFileDigest,
  verifiedHarnessBuild,
} from "./rust-build-identity.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

export type State = {
  pid: number;
  count: number;
  name: string;
  panelOpen: boolean;
  events: { name: string; at: number }[];
};
export type Report = {
  runId: string;
  status: string;
  stoppedAt: number | null;
  observationId: string | null;
  requiresObservation: boolean;
  elapsedMs: number;
  steps: {
    index: number;
    status: string;
    dispatched: boolean | null;
    errorCode?: string;
  }[];
};

export async function harness(
  options: {
    suite?:
      | "rust-workflows"
      | "native-interaction-loop"
      | "rust-production"
      | "rust-late-ax-negatives"
      | "rust-presentation"
      | "rust-session-owner-crash"
      | "rust-saved-workflows";
    fixtureSource?: string;
  } = {},
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only suite");
  const suite = options.suite ?? "rust-workflows";
  const root = resolve(import.meta.dir, "..");
  const artifact = resolve(root, `artifacts/${suite}-${Date.now()}`);
  const privateDir = resolve(artifact, "private");
  const fixtureDir = resolve(artifact, "Rust Workflows Fixture.app");
  const binary = resolve(fixtureDir, "Contents/MacOS/workflows-fixture");
  const statePath = resolve(privateDir, "fixture.json");
  const bundleId = "dev.novnski.macos-computer-use.fixture.rust-workflows";
  await mkdir(artifact, { recursive: true, mode: 0o700 });
  const fixtureSource = options.fixtureSource ?? "e2e/BatchFixture.swift";
  let buildIdentity: ReturnType<typeof verifiedHarnessBuild>;
  let testSources: { harness: string; fixturePath: string; fixture: string };
  try {
    buildIdentity = verifiedHarnessBuild(root);
    testSources = {
      harness: harnessFileDigest(
        resolve(root, "e2e/rust-workflows-harness.ts"),
      ),
      fixturePath: fixtureSource,
      fixture: harnessFileDigest(resolve(root, fixtureSource)),
    };
  } catch (error) {
    await writeFile(
      resolve(artifact, "report.json"),
      JSON.stringify(
        {
          version: 1,
          suite,
          passed: false,
          phase: "build-identity",
          error: String(error),
        },
        null,
        2,
      ),
    );
    throw error;
  }
  const revision = buildIdentity.source.commit;
  await mkdir(resolve(fixtureDir, "Contents/MacOS"), { recursive: true });
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  await chmod(privateDir, 0o700);
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      fixtureSource,
      "-o",
      binary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(fixtureDir, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Workflows Fixture</string><key>CFBundleExecutable</key><string>workflows-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(fixtureDir);
  const userFront = frontmostApp();
  const readState = async (): Promise<State> =>
    JSON.parse(await readFile(statePath, "utf8"));
  const fixture = await launchInBackground(fixtureDir, [statePath], async () =>
    existsSync(statePath) ? (await readState()).pid : undefined,
  );
  const clients: Client[] = [];
  const transports = new Map<Client, StdioClientTransport>();
  const tracePaths: string[] = [];
  const scenarios: Record<string, unknown>[] = [];
  let stderr = "";
  async function connect(label: string, extraEnv: Record<string, string> = {}) {
    const trace = resolve(privateDir, `${label}.jsonl`);
    tracePaths.push(trace);
    const tmp = resolve(privateDir, `${label}-tmp`);
    await mkdir(tmp);
    const client = new Client({
      name: `rust-workflows-${label}`,
      version: "1",
    });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: buildIdentity.serverAlias,
      env: migrationProbeEnvironment({
        ...processEnv(),
        TMPDIR: tmp,
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
        MACOS_COMPUTER_USE_TRACE_FILE: trace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-workflows-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-workflows",
        ...extraEnv,
      }),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    transports.set(client, transport);
    await client.connect(transport);
    return client;
  }
  async function terminateServer(client: Client) {
    const pid = transports.get(client)?.pid;
    assert.ok(pid, "workflow MCP server pid is available");
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
    assert.match(
      command,
      /dist\/mcu-server/,
      "refusing to terminate unrelated process",
    );
    process.kill(pid, "SIGTERM");
    await eventually(
      async () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      Boolean,
      "workflow MCP server stopped",
    );
  }
  async function call(
    client: Client,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    return (await client.callTool(
      { name, arguments: args },
      { timeout: 70_000, signal },
    )) as ToolResponse & { structuredContent?: unknown };
  }
  async function observe(client: Client, options: { limit?: number } = {}) {
    return rustObservation<Observation & { truncated: boolean }>(
      await call(client, "mcu_rust_observe", {
        app: String(fixture.pid),
        limit: 300,
        max_depth: 24,
        ...options,
      }),
    );
  }
  const json = <T>(response: ToolResponse): T => {
    assert.equal(response.isError, false, resultText(response));
    return JSON.parse(resultText(response)) as T;
  };
  async function report(
    client: Client,
    name: string,
    observation: Observation,
    steps: Record<string, unknown>[],
    extra: Record<string, unknown> = {},
  ) {
    const result = json<Report>(
      await call(client, name, {
        observation_id: observation.observationId,
        steps,
        name: "fixture-reviewed-workflow",
        ...extra,
      }),
    );
    scenarios.push({ scenario: name, ...result });
    return result;
  }
  let commandSequence = 0;
  async function command(text: string, event: string) {
    const previous = (await readState()).events.length;
    await writeFile(`${statePath}.cmd.${++commandSequence}`, `${text}\n`);
    await eventually(
      readState,
      (state) => state.events.slice(previous).some((row) => row.name === event),
      `fixture ${event}`,
    );
  }
  async function reset() {
    await command("workflow_reset", "reset");
    assert.equal((await readState()).count, 0);
  }
  async function traceEnds(path = tracePaths[0]) {
    assert.ok(path);
    return (await readFile(path, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => {
        if (!line) return false;
        const event = JSON.parse(line) as {
          event: string;
          fields?: { operation?: string };
        };
        return (
          event.event === "span_end" &&
          event.fields?.operation === "engine.batch"
        );
      }).length;
  }
  async function close(error?: unknown) {
    let outcome = error;
    try {
      assertUserFocusKept(userFront, "Rust workflow suite");
    } catch (focusError) {
      outcome ??= focusError;
    }
    for (const client of clients) await client.close().catch(() => {});
    const state = await readState();
    fixture.kill();
    await writeFile(
      resolve(artifact, "report.json"),
      `${JSON.stringify({ version: 1, suite, passed: outcome === undefined, error: outcome ? String(outcome) : undefined, revision, buildIdentity, testSources, scenarios, fixture: state, traces: tracePaths }, null, 2)}\n`,
    );
    await writeFile(resolve(privateDir, "stderr.log"), stderr);
    if (outcome !== error) throw outcome;
  }
  return {
    artifact,
    buildIdentity,
    testSources,
    root,
    privateDir,
    connect,
    call,
    observe,
    report,
    json,
    readState,
    reset,
    command,
    terminateServer,
    serverStderr: () => stderr,
    traceEnds,
    actionLockAvailable,
    scenarios,
    close,
    fixture,
  };
}
