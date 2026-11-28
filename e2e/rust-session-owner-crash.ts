// Real MCP-server SIGKILL, native fixture input and typed app-engine recovery.
// Failure inventory: docs/research-map/evidence/session-owner-recovery-failure-modes.txt.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { publicData } from "./rust-capture-artifact-wire.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import {
  engine,
  eventually,
  type Row,
  ready,
  status,
  stop,
} from "./rust-startup-install-wire.js";
import { harness } from "./rust-workflows-harness.js";
import { socketPath } from "./socket-dir.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const h = await harness({ suite: "rust-session-owner-crash" });
const socket = socketPath("session-owner-crash.sock");
const ownerSession = `owner-crash-${randomUUID()}`;
const evidence: Row = {
  transport: "direct production EngineSocketClient from real mcu-server",
  appMode: "explicit VM engine_only diagnostic",
  browserGuardianRecoveryRequiredSuite: "rust-browser-api",
  pidReuseProtection:
    "kernel start identity source contract; no forced PID-reuse workload",
};
const clients: { client: Client; transport: StdioClientTransport }[] = [];
const hosts: ReturnType<typeof startHost>[] = [];
let failure: unknown;
const cleanupFailures: string[] = [];
function startHost(index: number) {
  const child = spawn(h.buildIdentity.worker, ["--engine-host"], {
    cwd: h.root,
    env: privateEngineEnvironment(
      h.root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_DESKTOP_STATE_DIR: resolve(
          h.privateDir,
          "desktop-state",
        ),
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.mcu.owner-crash.${process.pid}`,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          h.privateDir,
          `engine-${index}.jsonl`,
        ),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.on("data", () => {});
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-8000);
  });
  let launchError: Error | undefined;
  child.on("error", (error) => {
    launchError = error;
  });
  const closed = () =>
    Boolean(
      launchError || child.exitCode !== null || child.signalCode !== null,
    );
  return {
    child,
    closed,
    stderr: () => stderr,
    launchError: () => launchError,
  };
}
async function connect(label: string, sessionId: string) {
  const client = new Client({ name: `owner-recovery-${label}`, version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(h.root, "dist/mcu-server"),
    env: Object.fromEntries(
      Object.entries({
        ...process.env,
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
        MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_ENGINE_SESSION_ID: sessionId,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          h.privateDir,
          `${label}-server.jsonl`,
        ),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      }).filter((row): row is [string, string] => row[1] !== undefined),
    ),
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-8000);
  });
  clients.push({ client, transport });
  await client.connect(transport);
  return { client, transport, stderr: () => stderr };
}
type ObservedControl = {
  elementId: string;
  role?: string;
  title?: string;
  description?: string;
  value?: string;
};
async function observeFixture(client: Client) {
  const reply = publicData(
    await client.callTool({
      name: "macos_observe",
      arguments: {
        app: String(h.fixture.pid),
        format: "json",
        limit: 300,
        max_depth: 24,
      },
    }),
  );
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const data = reply.data as {
    observationId: string;
    elements: ObservedControl[];
  };
  assert(data.observationId && Array.isArray(data.elements));
  return data;
}
function button(rows: ObservedControl[], label: string) {
  const matches = rows.filter(
    (row) =>
      row.role === "AXButton" &&
      [row.title, row.description, row.value].includes(label),
  );
  assert.equal(matches.length, 1, `expected one fixture button named ${label}`);
  assert(matches[0]?.elementId);
  return matches[0].elementId;
}
try {
  const firstHost = startHost(1);
  hosts.push(firstHost);
  const initial = await ready(socket, false);
  assert.equal(initial.activeSessions, 0);
  const owner = await connect("crashed", ownerSession);
  const ownerPid = owner.transport.pid;
  assert(
    ownerPid && ownerPid > 0,
    "owned Stdio transport exposes its real server PID",
  );
  const command = execFileSync(
    "/bin/ps",
    ["-p", String(ownerPid), "-o", "command="],
    { encoding: "utf8" },
  ).trim();
  assert(
    command.startsWith(resolve(h.root, "dist/mcu-server")),
    "refuse to signal an unrelated process",
  );
  const enrolled = await eventually(
    async () => status(socket),
    (value) => value.activeSessions === 1,
    "real remote MCP process owns one canonical lease",
  );
  const foreignClose = await engine(
    socket,
    { method: "session_disconnected" },
    ownerSession,
  );
  assert.equal(foreignClose.error?.code, "session_owner_mismatch");
  const foreignWork = await engine(
    socket,
    { method: "snapshot" },
    ownerSession,
  );
  assert.equal(foreignWork.error?.code, "session_owner_mismatch");
  assert.equal((await status(socket)).activeSessions, 1);
  evidence.ownerBinding = { ownerPid, enrolled, foreignClose, foreignWork };

  await h.reset();
  const observation = await observeFixture(owner.client);
  const elementId = button(observation.elements, "Increment");
  const waitMs = 10_000;
  const requestedAt = performance.now();
  let requestSettled = false;
  const pending = h
    .call(owner.client, "macos_batch", {
      app: String(h.fixture.pid),
      observationId: observation.observationId,
      steps: [
        {
          type: "click",
          elementId,
          expect: {
            wait: {
              kind: "element",
              state: "appears",
              match: { role: "AXButton", identifier: "batch.workflow-grow" },
            },
            timeoutMs: waitMs,
          },
        },
        { type: "click", elementId },
      ],
    })
    .then(
      (result) => {
        requestSettled = true;
        return { result };
      },
      (error) => {
        requestSettled = true;
        return { error: String(error) };
      },
    );
  await eventually(
    h.readState,
    (value) => value.count === 1,
    "first real native press delivered before owner death",
  );
  const beforeKill = await status(socket);
  assert(beforeKill.activeRequests >= 1);
  assert.equal(beforeKill.activeSessions, 1);
  assert.equal(
    requestSettled,
    false,
    "native sequence is still pending at SIGKILL",
  );
  const killedAt = new Date().toISOString();
  // Explicitly authorized fault: only this test-owned real MCP child, never app/user Chrome.
  process.kill(ownerPid, "SIGKILL");
  await eventually(
    async () => {
      try {
        process.kill(ownerPid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        throw error;
      }
    },
    Boolean,
    "real MCP owner SIGKILL observed",
  );
  const closing = await status(socket);
  const oldSession = await engine(socket, { method: "snapshot" }, ownerSession);
  assert.equal(oldSession.error?.code, "session_cleanup_pending");
  // Make the previously missing condition true AFTER death. A surviving native run
  // could now send its second press; the fixture independently records any such delivery.
  await h.command("workflow_growing", "workflow_growing");
  const samples: Row[] = [];
  assert(
    performance.now() - requestedAt < waitMs,
    "the fixture revealed the condition before the public expectation could time out",
  );
  const stableUntil = Date.now() + 3000;
  while (Date.now() < stableUntil) {
    const value = await h.readState();
    samples.push({ at: new Date().toISOString(), count: value.count });
    assert.equal(
      value.count,
      1,
      "no native next-step input after owner SIGKILL",
    );
    await Bun.sleep(50);
  }
  const idle = await eventually(
    async () => status(socket),
    (value) =>
      value.activeSessions === 0 && !value.busy && value.activeRequests === 0,
    "owner lease releases only after actual engine-owned cleanup",
    20_000,
  );
  assert.equal((idle as unknown as Row).unknownSessions, 0);
  assert.equal((idle as unknown as Row).resourceLeases, 0);
  evidence.sigkill = {
    ownerPid,
    killedAt,
    beforeKill,
    closing,
    oldSession,
    requestOutcome: await pending,
    samples,
    idle,
    serverStderr: owner.stderr(),
  };

  const fresh = await connect("fresh", `fresh-${randomUUID()}`);
  const freshObservation = await observeFixture(fresh.client);
  button(freshObservation.elements, "Growing increment");
  assert.equal((await h.readState()).count, 1);
  await fresh.client.close();
  const afterFreshClose = await eventually(
    async () => status(socket),
    (value) => value.activeSessions === 0 && !value.busy,
    "normal connection also retains cleanup until acknowledgment",
  );
  await stop(socket);
  await eventually(
    async () => firstHost.closed(),
    Boolean,
    "idle diagnostic app exits by accepted lifecycle reply",
  );
  assert.equal(firstHost.child.exitCode, 0, firstHost.stderr());
  assert.equal(firstHost.child.signalCode, null);
  evidence.acceptedRestartBoundary = {
    afterFreshClose,
    oldInstanceId: initial.instanceId,
    appExitCode: firstHost.child.exitCode,
  };

  const replacement = startHost(2);
  hosts.push(replacement);
  const restarted = await ready(socket, false);
  assert.notEqual(restarted.instanceId, initial.instanceId);
  assert.equal(restarted.buildId, initial.buildId);
  const staleStop = await engine(socket, {
    method: "lifecycle",
    action: "shutdown_if_idle",
    expectedInstanceId: initial.instanceId,
  });
  assert.equal(staleStop.error?.code, "lifecycle_instance_mismatch");
  assert.equal((await status(socket)).stopping, false);
  await stop(socket);
  await eventually(
    async () => replacement.closed(),
    Boolean,
    "replacement diagnostic app exits cleanly",
  );
  assert.equal(replacement.child.exitCode, 0);
  evidence.restarted = {
    status: restarted,
    staleStop,
    appExitCode: replacement.child.exitCode,
    fixture: await h.readState(),
  };
} catch (error) {
  failure = error;
} finally {
  for (const connection of clients) {
    try {
      await connection.client.close();
    } catch (error) {
      cleanupFailures.push(String(error));
    }
  }
  try {
    if (existsSync(socket)) await stop(socket);
  } catch (error) {
    cleanupFailures.push(String(error));
  }
  for (const host of hosts) {
    if (!host.closed()) {
      cleanupFailures.push(
        `owned engine remains unconfirmed: ${host.stderr()}`,
      );
      // A failed/unknown cleanup is evidence, not permission to force-kill the app.
      // The VM workflow owns final guest shutdown after this failed suite returns.
      host.child.unref();
      host.child.stdout.destroy();
      host.child.stderr.destroy();
    }
    if (host.launchError()) cleanupFailures.push(String(host.launchError()));
  }
  try {
    await h.close(failure);
  } catch (error) {
    cleanupFailures.push(String(error));
  }
  const fixture = await readFile(resolve(h.privateDir, "fixture.json"), "utf8")
    .then(JSON.parse)
    .catch(() => undefined);
  await writeFile(
    resolve(h.artifact, "session-owner-recovery-evidence.json"),
    JSON.stringify(
      {
        suite: "rust-session-owner-crash",
        ok: !failure && !cleanupFailures.length,
        evidence,
        fixture,
        error: failure ? String(failure) : null,
        cleanupFailures,
        forcedSignalBoundary:
          "only the owned mcu-server SIGKILL fault; apps exit through lifecycle IPC",
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
assert.deepEqual(cleanupFailures, []);
console.log(
  `PASS rust-session-owner-crash; artifact ${h.artifact}/session-owner-recovery-evidence.json`,
);
