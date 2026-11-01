// Real public MCP and gateway transports. No tool/worker result is synthesized.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { finished } from "node:stream/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  type Command,
  command,
  digest,
  json,
  object,
  protocol,
  type Role,
  type RuntimeSample,
  type Span,
  vmIdentity,
} from "./rust-release-performance-model.js";

const traceKey = "dev.novnski.macos-computer-use/trace";
const tool = "macos_list_apps";
export type OpenClient = {
  client: Client;
  transport: StdioClientTransport;
  pid: number;
  initializeMs: number;
  close(): Promise<void>;
};
export type Lane = {
  role: Role;
  round: number;
  env: Record<string, string>;
  app: string;
  cli: string;
  directory: string;
  socket: string;
  engineSocket: string;
  gatewayDirectory: string;
  appPid: number;
  instanceId?: string;
  direct: OpenClient;
  directCommand: Command;
  gatewayCommand: Command;
  gateway?: OpenClient;
  gatewayAttempted: boolean;
  gatewaySession?: string;
  gatewayPid?: number;
  gatewayServerPid?: number;
  coldReadyMs: number;
  traces: Span[];
  cleanup: unknown;
  close(): Promise<void>;
};

export async function openClient(
  launch: Command,
  log: string,
): Promise<OpenClient> {
  const client = new Client({ name: "rust-release-performance", version: "1" });
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: launch.env,
    stderr: "pipe",
    cwd: launch.cwd,
  });
  const stream = createWriteStream(log, { flags: "wx", mode: 0o600 });
  let logBytes = 0;
  transport.stderr?.on("data", (bytes: Buffer) => {
    logBytes += bytes.length;
    if (logBytes <= 4 * 1024 * 1024) stream.write(bytes);
  });
  const started = performance.now();
  try {
    await client.connect(transport);
    const initializeMs = performance.now() - started;
    const pid = transport.pid;
    assert.ok(pid && pid > 0);
    let closed = false;
    return {
      client,
      transport,
      pid,
      initializeMs,
      async close() {
        if (closed) return;
        closed = true;
        await client.close();
        stream.end();
        await finished(stream);
        assert.ok(
          logBytes <= 4 * 1024 * 1024,
          "Product stderr exceeded evidence limit",
        );
      },
    };
  } catch (error) {
    await client.close().catch(() => {});
    stream.end();
    await finished(stream).catch(() => {});
    throw error;
  }
}
export async function rawLegacy(
  socket: string,
  method: string,
): Promise<Record<string, unknown>> {
  return new Promise((yes, no) => {
    const peer = createConnection(socket);
    let buffer = "";
    let done = false;
    const fail = (error: Error) => {
      if (done) return;
      done = true;
      peer.destroy();
      no(error);
    };
    peer.on("error", fail);
    peer.on("end", () => {
      if (!done) fail(new Error("Legacy control closed without a reply"));
    });
    peer.setTimeout(5000, () => fail(new Error("Legacy control timeout")));
    peer.on("connect", () =>
      peer.write(`${JSON.stringify({ id: 1, method })}\n`),
    );
    peer.on("data", (bytes) => {
      buffer += bytes;
      if (buffer.length > 1024 * 1024)
        return fail(new Error("Legacy control reply too large"));
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const reply = object(JSON.parse(buffer.slice(0, newline)));
        if (reply.ok !== true)
          throw new Error(
            `Legacy control refused: ${String(object(reply.error).code)}`,
          );
        done = true;
        peer.end();
        yes(object(reply.result));
      } catch (error) {
        fail(error as Error);
      }
    });
  });
}
async function ownerExited(pid: number) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    try {
      const state = (
        await command("/bin/ps", ["-p", String(pid), "-o", "stat="])
      ).stdout.trim();
      if (!state || state.startsWith("Z")) return true;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
      };
      try {
        process.kill(pid, 0);
      } catch (probe) {
        if ((probe as NodeJS.ErrnoException).code === "ESRCH") return true;
      }
      throw new Error(`Cannot verify owned process exit: ${String(error)}`);
    }
    await Bun.sleep(50);
  }
  return false;
}
export async function candidateStatus(lane: Pick<Lane, "cli" | "env">) {
  const result = await command(lane.cli, ["status", "--json", "--no-launch"], {
    env: lane.env,
  });
  const envelope = object(JSON.parse(result.stdout));
  assert.equal(envelope.ok, true);
  return object(envelope.data);
}
export async function startLane(input: {
  root: string;
  role: Role;
  round: number;
  candidate: string;
  baseline: string;
  node: string;
  directory: string;
  sockets: string;
}): Promise<Lane> {
  await vmIdentity();
  const { root, role, round, directory } = input;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(input.sockets, { recursive: true, mode: 0o700 });
  const app =
    role === "candidate"
      ? input.candidate
      : resolve(input.baseline, "build/macOS Computer Use Worker.app");
  const cli = resolve(app, "Contents/MacOS/mcu");
  const socket = resolve(input.sockets, "worker.sock");
  const engineSocket = `${socket}.engine`;
  const gatewayDirectory = resolve(input.sockets, "gateway");
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key] as string;
  }
  Object.assign(env, {
    MACOS_COMPUTER_USE_E2E_VM: "1",
    MACOS_COMPUTER_USE_E2E_TEST_GRANTS: "1",
    MACOS_COMPUTER_USE_E2E_RUNTIME:
      role === "candidate" ? "rust" : "legacy-baseline",
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_WORKER_APP: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDirectory,
    MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(directory, "activity"),
    MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.macos-computer-use.perf.${role}.${round}.${process.pid}`,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "core",
    MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "0",
    MACOS_COMPUTER_USE_RUN_ID: `release-performance-${process.pid}`,
    MACOS_COMPUTER_USE_SUITE: "rust-release-performance",
    MACOS_COMPUTER_USE_TRACE_FILE: resolve(directory, "trace.jsonl"),
    MACOS_COMPUTER_USE_TIMINGS: role === "baseline" ? "1" : "0",
  });
  if (role === "baseline") env.MACOS_COMPUTER_USE_NODE_PATH = input.node;
  else {
    env.MACOS_COMPUTER_USE_PRIVATE_ENGINE = "1";
    env.MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE = "app";
    env.MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER = "1";
    env.MACOS_COMPUTER_USE_MIGRATION_PROBE = "0";
  }
  const selectedRoot = role === "baseline" ? input.baseline : root;
  const directSelect = productLaunch(selectedRoot, "mcp", env);
  Object.assign(env, directSelect.env);
  const directCommand: Command = { ...directSelect, cwd: selectedRoot, env };
  const gatewaySelect = productLaunch(selectedRoot, "gateway", env);
  const gatewayCommand: Command = {
    ...gatewaySelect,
    cwd: selectedRoot,
    env: { ...env, ...gatewaySelect.env },
  };
  const cold = performance.now();
  const direct = await openClient(
    directCommand,
    resolve(directory, "direct-holder.stderr.jsonl"),
  );
  let owner: Record<string, unknown> = {};
  try {
    const warmed = await direct.client.callTool(
      { name: tool, arguments: {} },
      { timeout: 30000 },
    );
    assert.notEqual(
      warmed.isError,
      true,
      "Public native read failed during warmup",
    );
    owner =
      role === "candidate"
        ? await candidateStatus({ cli, env })
        : await rawLegacy(socket, "permissions");
    const pid = Number(owner.pid);
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
    if (role === "candidate") {
      assert.equal(owner.ready, true);
      assert.equal(owner.presentationReady, true);
      assert.equal(owner.readinessMode, "operator_presentation");
      assert.equal(typeof owner.instanceId, "string");
      assert.match(String(owner.buildId), /^[0-9a-f]{64}$/);
      assert.equal(
        owner.buildId,
        (await digest(resolve(app, "Contents/MacOS/macos-computer-use-worker")))
          .sha256,
        "Live owner loaded code differs from the selected signed app",
      );
    }
    const lane: Lane = {
      role,
      round,
      env,
      app,
      cli,
      directory,
      socket,
      engineSocket,
      gatewayDirectory,
      appPid: pid,
      instanceId:
        typeof owner.instanceId === "string" ? owner.instanceId : undefined,
      direct,
      directCommand,
      gatewayCommand,
      coldReadyMs: performance.now() - cold,
      traces: [],
      gatewayAttempted: false,
      cleanup: null,
      async close() {
        const errors: string[] = [];
        if (lane.gatewaySession && lane.gateway) {
          try {
            const result: Awaited<ReturnType<Client["callTool"]>> =
              await lane.gateway.client.callTool(
                {
                  name: "session_close",
                  arguments: { session_id: lane.gatewaySession },
                },
                { timeout: 10000 },
              );
            assert.notEqual(result.isError, true);
          } catch (error) {
            errors.push(`gateway session close: ${String(error)}`);
          }
          lane.gatewaySession = undefined;
        }
        await lane.gateway
          ?.close()
          .catch((error) =>
            errors.push(`gateway proxy close: ${String(error)}`),
          );
        if (lane.gatewayAttempted) {
          try {
            await command(
              lane.gatewayCommand.command,
              [...lane.gatewayCommand.args, "--stop"],
              {
                env: lane.gatewayCommand.env,
                cwd: lane.gatewayCommand.cwd,
                timeout: 15000,
              },
            );
          } catch (error) {
            errors.push(`gateway stop: ${String(error)}`);
          }
        }
        if (lane.gatewayAttempted && !lane.gatewayPid)
          errors.push(
            "Gateway startup was attempted but its process identity was not confirmed; private scope retained",
          );
        await lane.direct
          .close()
          .catch((error) => errors.push(`direct close: ${String(error)}`));
        let stopError: string | undefined;
        try {
          if (role === "candidate") {
            assert.ok(lane.instanceId);
            await command(
              cli,
              [
                "stop",
                "--expected-instance",
                lane.instanceId,
                "--json",
                "--no-launch",
              ],
              { env, timeout: 20000 },
            );
          } else await rawLegacy(socket, "shutdown_if_idle");
        } catch (error) {
          stopError = String(error);
        }
        const exited = await ownerExited(lane.appPid);
        if (!exited)
          errors.push(
            `Owned app did not exit${stopError ? `: ${stopError}` : ""}`,
          );
        if (lane.gatewayPid && !(await ownerExited(lane.gatewayPid)))
          errors.push("Owned gateway daemon did not exit");
        if (!(await ownerExited(lane.direct.pid)))
          errors.push("Owned direct MCP process did not exit");
        lane.cleanup = {
          appPid: lane.appPid,
          appExited: exited,
          stopError,
          errors,
        };
        assert.equal(errors.length, 0, errors.join("\n"));
      },
    };
    return lane;
  } catch (error) {
    await direct.close().catch(() => {});
    if (Number(owner.pid) > 0) {
      if (role === "candidate" && typeof owner.instanceId === "string")
        await command(
          cli,
          [
            "stop",
            "--expected-instance",
            owner.instanceId,
            "--json",
            "--no-launch",
          ],
          { env },
        ).catch(() => {});
      else if (role === "baseline")
        await rawLegacy(socket, "shutdown_if_idle").catch(() => {});
    }
    throw error;
  }
}
export async function measureStarts(lane: Lane): Promise<RuntimeSample[]> {
  const samples: RuntimeSample[] = [];
  for (
    let index = -protocol.warmups;
    index < protocol.measuredStartsPerRound;
    index++
  ) {
    const started = performance.now();
    let connection: OpenClient | undefined;
    try {
      connection = await openClient(
        lane.directCommand,
        resolve(lane.directory, `initialize-${index}.stderr.jsonl`),
      );
      if (index >= 0)
        samples.push({
          role: lane.role,
          round: lane.round,
          index,
          kind: "initialize",
          ok: true,
          wallMs: connection.initializeMs,
        });
    } catch (error) {
      if (index >= 0)
        samples.push({
          role: lane.role,
          round: lane.round,
          index,
          kind: "initialize",
          ok: false,
          wallMs: performance.now() - started,
          error: String(error),
        });
      else throw error;
    } finally {
      if (index >= 0)
        await json(resolve(lane.directory, "startup-attempts.json"), samples);
      await connection?.close();
    }
  }
  return samples;
}
export async function measureGateway(lane: Lane): Promise<RuntimeSample[]> {
  lane.gatewayAttempted = true;
  lane.gateway = await openClient(
    lane.gatewayCommand,
    resolve(lane.directory, "gateway.stderr.jsonl"),
  );
  const opened = await lane.gateway.client.callTool(
    { name: "session_open", arguments: {} },
    { timeout: 30000 },
  );
  assert.notEqual(opened.isError, true);
  const text = opened.content.find((value) => value.type === "text");
  assert.ok(text && text.type === "text");
  const state = object(JSON.parse(text.text));
  assert.equal(typeof state.session_id, "string");
  lane.gatewaySession = String(state.session_id);
  lane.gatewayPid = Number(state.daemonPid);
  lane.gatewayServerPid = Number(state.serverPid);
  assert.ok(lane.gatewayPid > 0 && lane.gatewayServerPid > 0);
  const samples: RuntimeSample[] = [];
  for (
    let index = -protocol.warmups;
    index < protocol.measuredGatewayCallsPerRound;
    index++
  ) {
    const traceId = randomUUID();
    const spanId = randomUUID();
    const start = performance.now();
    try {
      const result: Awaited<ReturnType<Client["callTool"]>> =
        await lane.gateway.client.callTool(
          {
            name: tool,
            arguments: { session_id: lane.gatewaySession },
            _meta: {
              [traceKey]: {
                version: 1,
                trace: {
                  traceId,
                  spanId,
                  runId: `release-performance-${process.pid}`,
                  suite: "rust-release-performance",
                  taskId: "gateway-overhead",
                  episodeId: `r${lane.round}-i${index}`,
                },
              },
            },
          },
          { timeout: 30000 },
        );
      const wallMs = performance.now() - start;
      assert.notEqual(
        result.isError,
        true,
        "Gateway public native read failed",
      );
      if (index >= 0) {
        const legacyMs: unknown = object(object(result._meta).timings).serverMs;
        if (lane.role === "baseline" && typeof legacyMs === "number")
          assert.ok(
            Number.isFinite(legacyMs) && legacyMs >= 0 && wallMs >= legacyMs,
            "Negative/invalid legacy same-call upstream timing",
          );
        samples.push({
          role: lane.role,
          round: lane.round,
          index,
          kind: "gateway",
          ok: true,
          wallMs,
          traceId,
          ...(lane.role === "baseline" && typeof legacyMs === "number"
            ? { upstreamMs: legacyMs, overheadMs: wallMs - legacyMs }
            : {}),
        });
      }
    } catch (error) {
      if (index >= 0)
        samples.push({
          role: lane.role,
          round: lane.round,
          index,
          kind: "gateway",
          ok: false,
          wallMs: performance.now() - start,
          traceId,
          error: String(error),
        });
      else throw error;
    }
    if (index >= 0)
      await json(resolve(lane.directory, "gateway-attempts.json"), samples);
  }
  return samples;
}
