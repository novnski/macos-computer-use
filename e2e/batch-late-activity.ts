// VM E2E for late AX Activity and telemetry. Called by batch.ts with its own fixture.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productExecutable,
  productLaunch,
} from "../scripts/product-entrypoints.js";
import { verifyInterruptions } from "./batch-late-activity-interrupt.js";
import { verifyKnownOutcomes } from "./batch-late-activity-known.js";
import {
  count,
  envelope,
  mark,
  meta,
  rawData,
  rows,
  safeRow,
  verifyTraces,
} from "./batch-late-activity-support.js";
import { eventually, type FixtureState, type Json } from "./batch-support.js";
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";

type Context = {
  root: string;
  dir: string;
  env: Record<string, string>;
  readState: () => Promise<FixtureState>;
  reset: () => Promise<void>;
};
export async function verifyLateActivity(
  ctx: Context,
): Promise<Record<string, unknown>> {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM-only native E2E",
  );
  const { root, dir, env, readState, reset } = ctx;
  const socket = socketPath("la.sock");
  const engineSocket = `${socket}.engine`;
  // Telemetry refuses a trace directory that is not 0700; the suite's artifact folder is 0755.
  const privateDir = resolve(dir, "late-activity-private");
  mkdirSync(privateDir, { mode: 0o700 });
  const activityDir = resolve(privateDir, "journal");
  const appTrace = resolve(privateDir, "app.jsonl");
  const publicTrace = resolve(privateDir, "public.jsonl");
  const rawTrace = resolve(privateDir, "raw.jsonl");
  const ready = resolve(privateDir, "ready");
  const stop = resolve(privateDir, "stop");
  const artifact = resolve(dir, "late-activity-result.json");
  const menu = resolve(dir, "late-activity-menu");
  let configured: Record<string, string>;
  let appBinary: string;
  try {
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-framework",
        "AppKit",
        resolve(root, "e2e/MenuControl.swift"),
        "-o",
        menu,
      ],
      { cwd: root, stdio: "pipe" },
    );
    signForTests(menu);
    configured = {
      ...privateEngineEnvironment(
        root,
        {
          ...env,
          MACOS_COMPUTER_USE_SOCKET_PATH: socket,
          MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
          MACOS_COMPUTER_USE_ACTIVITY_DIR: activityDir,
          MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
          MACOS_COMPUTER_USE_READY_FILE: ready,
          MACOS_COMPUTER_USE_STOP_FILE: stop,
          MACOS_COMPUTER_USE_LOG_STDERR: "0",
        },
        "app",
      ),
      // Private app mode without opening/activating the preview window.
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "0",
    };
    appBinary = productExecutable(root, "macos-computer-use-worker", {
      ...env,
      MACOS_COMPUTER_USE_APP_PATH: env.MACOS_COMPUTER_USE_APP_PATH,
    });
  } catch (error) {
    await writeFile(
      artifact,
      JSON.stringify({
        outcome: "failed",
        phase: "setup",
        error: String(error),
      }),
      { mode: 0o600 },
    );
    throw error;
  }
  const app = spawn(appBinary, [], {
    cwd: root,
    env: configured,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let appStderrBytes = 0;
  app.stderr?.on("data", (chunk: Buffer) => {
    appStderrBytes += chunk.length;
  });
  let appExited = false;
  let appExitCode: number | null | undefined;
  let appExitSignal: string | null | undefined;
  app.once("exit", (code, signal) => {
    appExited = true;
    appExitCode = code;
    appExitSignal = signal;
  });
  app.once("error", () => {
    appExited = true;
    appExitCode = null;
    appExitSignal = "spawn_error";
  });
  const publicClient = new Client({
    name: "late-public-activity-e2e",
    version: "1",
  });
  const rawClient = new Client({ name: "late-raw-activity-e2e", version: "1" });
  const clients: Client[] = [];
  const traces = {
    public: mark(),
    raw: mark(),
    cancelled: mark(),
    stopped: mark(),
    known: mark(),
  };
  const evidence: Json = {
    outcome: "failed",
    traces,
    rows: {},
    responses: {},
    trials: {},
    fixture: {},
    traceReadback: {},
  };
  const secret = `late-private-${randomUUID()}`;
  let failure: unknown;
  let cleanup: Json = {};
  try {
    await eventually(
      () => Promise.resolve(existsSync(ready) || appExited),
      Boolean,
      "private app ready",
      15_000,
    );
    assert.ok(
      !appExited && existsSync(ready),
      "private app exited before readiness",
    );
    const publicEnv = {
      ...configured,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_TRACE_FILE: publicTrace,
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    };
    await publicClient.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", publicEnv),
        stderr: "pipe",
      }),
    );
    clients.push(publicClient);
    const rawEnv = migrationProbeEnvironment({
      ...configured,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_TRACE_FILE: rawTrace,
    });
    await rawClient.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: rawEnv,
        stderr: "pipe",
      }),
    );
    clients.push(rawClient);
    await rawClient.listTools();
    await reset();
    const fixture = await readState();
    const target = String(fixture.pid);
    const timeline = resolve(activityDir, "timeline.jsonl");
    const pub = async (
      name: string,
      args: Record<string, unknown>,
      trace?: ReturnType<typeof mark>,
      signal?: AbortSignal,
    ) =>
      envelope(
        await publicClient.callTool(
          { name, arguments: args, ...(trace ? { _meta: meta(trace) } : {}) },
          { timeout: 30_000, signal },
        ),
      );
    const observe = async () => {
      // Read-only retry allows the fixture's AX thread to return after the prior slow action.
      const output = await eventually(
        () => pub("macos_observe", { app: target, format: "json" }),
        (value) => value.ok,
        "fresh public fixture observation",
        5_000,
      );
      assert.equal(output.ok, true, JSON.stringify(output.error));
      return output.data as Json;
    };
    const targetId = (observation: Json, title: string) => {
      const row = observation.elements.find(
        (element: Json) => element.title === title,
      );
      assert.ok(row?.elementId, `missing fixture control ${title}`);
      return row.elementId as string;
    };
    const action = async (
      title: string,
      summary: string,
      trace: ReturnType<typeof mark>,
    ) => {
      const observation = await observe();
      return pub(
        "macos_click",
        {
          observationId: observation.observationId,
          elementId: targetId(observation, title),
          summary,
        },
        trace,
      );
    };
    const waitRow = async (
      identity: (row: Json) => boolean,
      expected: (row: Json) => boolean,
    ) => {
      const matches = await eventually(
        () => rows(timeline),
        (entries) => {
          const matching = entries.filter(identity);
          return matching.length === 1 && expected(matching[0]);
        },
        "one persisted Activity row",
        10_000,
      );
      return matches.find(identity);
    };
    const unknownRow = (row: Json) =>
      row.outcome === "unknown" &&
      row.delivery === "unknown" &&
      (row.state === "interrupted" ||
        row.state === "stopped" ||
        row.state === "failed");
    const countAfter = async (name: string, prior: number) => {
      const state = await eventually(
        readState,
        (value) => count(value, name) >= prior + 1,
        `${name} delivered once`,
        15_000,
      );
      assert.equal(count(state, name), prior + 1, `${name} was not duplicated`);
      assert.equal(state.active, false, "fixture never activates");
      return state;
    };
    const now = await observe();
    const field = now.elements.find(
      (element: Json) => element.role === "AXTextField",
    );
    assert.ok(field?.elementId);
    const set = await pub("macos_set_value", {
      observationId: now.observationId,
      elementId: field.elementId,
      text: secret,
      summary: "Prepare Activity privacy fixture",
    });
    assert.equal(set.ok, true);
    await eventually(
      readState,
      (value) => value.name === secret,
      "private fixture value",
      5_000,
    );

    let prior = count(await readState(), "slow_pressed");
    const publicObservation = await observe();
    const publicLate = await pub(
      "macos_click",
      {
        observationId: publicObservation.observationId,
        elementId: targetId(publicObservation, "Slow press"),
        summary: "Late Activity public",
      },
      traces.public,
    );
    assert.equal(publicLate.ok, true, JSON.stringify(publicLate.error));
    assert.equal(publicLate.data?.dispatched, true);
    assert.equal(publicLate.data?.outcome, "unknown");
    assert.equal(publicLate.data?.replay, false);
    assert.equal(publicLate.data?.lateAction?.axError, -25204);
    assert.match(String(publicLate.data?.message), /-25204.*unconfirmed/i);
    assert.equal(publicLate.data?.effect?.kind, "unknown");
    assert.equal(publicLate.data?.requiresObservation, true);
    assert.equal(publicLate.data?.observationId, undefined);
    const publicAfter = await countAfter("slow_pressed", prior);
    evidence.trials.public = {
      before: prior,
      after: count(publicAfter, "slow_pressed"),
    };
    evidence.responses.public = {
      dispatched: publicLate.data?.dispatched,
      outcome: publicLate.data?.outcome,
      replay: publicLate.data?.replay,
      lateAction: publicLate.data?.lateAction,
      requiresObservation: publicLate.data?.requiresObservation,
      effectKind: publicLate.data?.effect?.kind,
    };
    // A wait-only sequence cannot repeat input; the original one-use authority must be gone.
    const stalePublic = await pub("macos_batch", {
      app: target,
      observationId: publicObservation.observationId,
      steps: [{ type: "wait", ms: 1 }],
    });
    assert.equal(stalePublic.ok, false);
    assert.equal(stalePublic.error?.code, "stale_observation");
    assert.equal(count(await readState(), "slow_pressed"), prior + 1);
    const publicRow = await waitRow(
      (row) => row.summary === "Late Activity public",
      unknownRow,
    );
    const activity = await eventually(
      () => pub("macos_activity", { limit: 500 }),
      (value) =>
        value.ok &&
        value.data?.entries?.some(
          (row: Json) => row.id === publicRow.id && row.delivery === "unknown",
        ),
      "session Activity readback",
      5_000,
    );
    assert.ok(
      activity.data?.entries?.some(
        (row: Json) => row.id === publicRow.id && row.delivery === "unknown",
      ),
    );
    evidence.rows.public = safeRow(publicRow);

    // The raw probe is a separate session and a deliberate new action with fresh authority.
    prior = count(await readState(), "slow_pressed");
    const rawObservationReply = await eventually(
      () =>
        rawClient.callTool(
          {
            name: "mcu_rust_observe",
            arguments: { app: target, limit: 500, max_depth: 14 },
          },
          { timeout: 30_000 },
        ),
      (reply) => reply.isError !== true,
      "fresh raw fixture observation",
      5_000,
    );
    const rawObservation = rustObservation<Json>(rawObservationReply);
    const slow = rawObservation.elements.find(
      (row: Json) => row.title === "Slow press",
    );
    assert.ok(slow?.id);
    const rawReply = await rawClient.callTool(
      {
        name: "mcu_rust_press",
        arguments: {
          observation_id: rawObservation.observationId,
          element_id: slow.id,
        },
        _meta: meta(traces.raw),
      },
      { timeout: 30_000 },
    );
    const rawLate = rawData(rawReply);
    assert.equal(rawLate.dispatched, true);
    assert.equal(rawLate.outcome, "unknown");
    assert.equal(rawLate.replay, false);
    assert.equal(rawLate.lateAction?.axError, -25204);
    assert.equal(rawLate.effect, undefined);
    assert.equal(rawLate.requiresObservation, true);
    assert.equal(rawLate.observationId, undefined);
    const rawAfter = await countAfter("slow_pressed", prior);
    evidence.trials.raw = {
      before: prior,
      after: count(rawAfter, "slow_pressed"),
    };
    evidence.responses.raw = {
      dispatched: rawLate.dispatched,
      outcome: rawLate.outcome,
      replay: rawLate.replay,
      lateAction: rawLate.lateAction,
      requiresObservation: rawLate.requiresObservation,
    };
    const staleRaw = await rawClient.callTool(
      {
        name: "mcu_rust_batch",
        arguments: {
          observation_id: rawObservation.observationId,
          steps: [
            {
              kind: "wait",
              condition: { kind: "element_exists", identifier: "batch.slow" },
              timeout_ms: 1,
            },
          ],
        },
      },
      { timeout: 30_000 },
    );
    assert.equal(staleRaw.isError, true);
    assert.match(
      String(staleRaw.content.find((part) => part.type === "text")?.text),
      /stale_observation/,
    );
    assert.equal(count(await readState(), "slow_pressed"), prior + 1);
    const rawRow = await waitRow(
      (row) =>
        row.client === "late-raw-activity-e2e" && row.operation === "press",
      unknownRow,
    );
    assert.notEqual(rawRow.session, publicRow.session);
    evidence.rows.raw = safeRow(rawRow);

    const known = await verifyKnownOutcomes({
      action,
      pub,
      observe,
      readState,
      waitRow,
      countAfter,
      trace: traces.known,
    });
    evidence.trials.known = known.trial;
    evidence.rows.known = safeRow(known.knownRow);
    evidence.rows.refused = safeRow(known.refusedRow);

    const interruption = await verifyInterruptions({
      pub,
      observe,
      targetId,
      readState,
      waitRow,
      unknownRow,
      countAfter,
      traces,
      menu,
    });
    const cancelRow = interruption.cancelled;
    const stopRow = interruption.stoppedRow;
    evidence.rows.cancelled = safeRow(cancelRow);
    evidence.rows.stopped = safeRow(stopRow);
    evidence.stop = interruption.stop;
    evidence.responses.cancelled = interruption.responses.cancelled;
    evidence.responses.stopped = interruption.responses.stopped;
    evidence.trials.cancelled = interruption.trials.cancelled;
    evidence.trials.stopped = interruption.trials.stopped;
    evidence.fixture = {
      pid: fixture.pid,
      active: (await readState()).active,
      slowStarted: count(await readState(), "slow_started"),
      slowPressed: count(await readState(), "slow_pressed"),
    };

    // No full AX result, target title, input value, error message or secret is retained.
    const journalText = await readFile(timeline, "utf8");
    assert.ok(
      !journalText.includes(secret) && !journalText.includes("Slow press"),
    );
    for (const row of [publicRow, rawRow, cancelRow, stopRow]) {
      assert.equal(row.effect, undefined);
      assert.equal(row.message, undefined);
      assert.equal(row.text, undefined);
      assert.equal(row.value, undefined);
    }
    // Close server sessions so trace writers flush before reading their end spans.
    for (const client of clients.splice(0)) await client.close();
    const traceFiles = [publicTrace, rawTrace, appTrace];
    const expected = [
      [traces.public.traceId, "mcp.macos_click", "unknown"],
      [traces.raw.traceId, "mcp.rust_press", "unknown"],
      [traces.cancelled.traceId, "mcp.macos_click", "unknown"],
      [traces.stopped.traceId, "mcp.macos_click", "unknown"],
      [traces.known.traceId, "mcp.macos_click", "success"],
      [traces.public.traceId, "engine.compatibility_action", "unknown"],
      [traces.raw.traceId, "engine.press", "unknown"],
      [traces.cancelled.traceId, "engine.compatibility_action", "unknown"],
      [traces.stopped.traceId, "engine.compatibility_action", "unknown"],
    ];
    evidence.traceReadback = await verifyTraces(traceFiles, expected, secret);
    evidence.outcome = "passed";
  } catch (error) {
    failure = error;
    evidence.failure = (
      error instanceof Error ? error.message : String(error)
    ).replaceAll(secret, "<redacted>");
  } finally {
    for (const client of clients.splice(0))
      await client.close().catch(() => {});
    // Query the private app's passive lifecycle status. Never force-quit an uncertain action.
    const cli = productLaunch(root, "cli", {
      ...configured,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    });
    const lifecycle = () => {
      const result = spawnSync(
        cli.command,
        [...cli.args, "status", "--json", "--no-launch"],
        { env: cli.env, encoding: "utf8", timeout: 3_000 },
      );
      try {
        return JSON.parse(result.stdout).data as Json;
      } catch {
        return { exit: result.status };
      }
    };
    if (!appExited) {
      try {
        const idle = await eventually(
          async () => lifecycle(),
          (value) => value.busy === false && value.activeSessions === 0,
          "private app idle",
          10_000,
        );
        cleanup = {
          idle: true,
          activeRequests: idle.activeRequests,
          activeSessions: idle.activeSessions,
        };
        await writeFile(stop, "stop\n");
        await eventually(
          async () => appExited,
          Boolean,
          "private app exit",
          10_000,
        );
      } catch (error) {
        cleanup = { idle: false, error: String(error) };
      }
    } else
      cleanup = { exited: true, exitCode: appExitCode, signal: appExitSignal };
    if (
      cleanup.idle !== true &&
      !(cleanup.exited === true && cleanup.exitCode === 0)
    ) {
      evidence.outcome = "failed";
      evidence.failure ??= "Private app cleanup was not confirmed";
    }
    evidence.cleanup = cleanup;
    evidence.appStderrBytes = appStderrBytes;
    await writeFile(artifact, `${JSON.stringify(evidence, null, 2)}\n`, {
      mode: 0o600,
    });
  }
  if (failure !== undefined) throw new Error(String(evidence.failure));
  assert.ok(
    cleanup.idle === true ||
      (cleanup.exited === true && cleanup.exitCode === 0),
    "private app cleanup was not confirmed",
  );
  return {
    artifact,
    public: evidence.rows.public,
    raw: evidence.rows.raw,
    cancelled: evidence.rows.cancelled,
    stopped: evidence.rows.stopped,
    traceReadback: evidence.traceReadback,
  };
}
