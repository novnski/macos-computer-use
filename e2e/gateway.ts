// Failure contract: artifacts/executor-persistence-20261016/FAILURES.md.
// Real MCP end-to-end checks: every call opens and closes a fresh stdio client.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productExecutable,
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { verifyGatewayDefaultDirectory } from "./gateway-default-directory.js";
import { buildFixture, startFixture } from "./native-fixture.js";
import { rustObservation } from "./rust-observation-result.js";
import {
  cleanupSocketDirectory,
  gatewayDir as gatewayDirectory,
  socketPath,
} from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
assert.equal(
  process.env.MACOS_COMPUTER_USE_E2E_VM,
  "1",
  "guest-only gateway suite",
);
// Sessions share this run's private engine and address the fixture by PID.
assert.equal(
  productRuntime(),
  "rust",
  "gateway suite requires the native product",
);
await stageTestWorker(root);
const directory = resolve(root, `artifacts/gateway-${Date.now()}`);
const gatewayDir = gatewayDirectory();
await mkdir(directory, { recursive: true });
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir,
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
} as Record<string, string>;
const selectedGateway = productLaunch(root, "gateway", env);
const gatewayCommand = selectedGateway.command;
const gatewayArgs = selectedGateway.args;
Object.assign(env, selectedGateway.env);
const stopGateway = () =>
  execFileSync(gatewayCommand, [...gatewayArgs, "--stop"], { env });
const records: unknown[] = [];
let outcome = "failed";
type Note = { at: number; progress: number; total?: number; message?: string };
const call = async (
  name: string,
  args: Record<string, unknown> = {},
  onProgress?: (note: Note) => void,
) => {
  const client = new Client({ name: "gateway-e2e", version: "1" });
  const started = Date.now();
  const transport = new StdioClientTransport({
    command: gatewayCommand,
    args: gatewayArgs,
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (data) => {
    stderr += data;
  });
  try {
    await client.connect(transport);
    const result = await client.callTool(
      { name, arguments: args },
      {
        timeout: 120000,
        ...(onProgress
          ? {
              onprogress: (value: Omit<Note, "at">) =>
                onProgress({ at: Date.now() - started, ...value }),
            }
          : {}),
      },
    );
    const text = result.content
      .filter((item) => item.type === "text")
      .map((item) => (item as { text: string }).text)
      .join("\n");
    records.push({ name, args, proxyPid: transport.pid, result });
    return { result, text };
  } catch (error) {
    records.push({ name, error: String(error), stderr });
    throw error;
  } finally {
    await client.close();
  }
};
const openSession = async () => {
  const result = await call("session_open");
  assert.ok(!result.result.isError, result.text);
  return JSON.parse(result.text) as {
    session_id: string;
    serverPid: number;
    daemonPid: number;
  };
};
const listApps = (session_id: string) =>
  call("macos_list_apps", { session_id });
let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
try {
  records.push({
    defaultDirectory: await verifyGatewayDefaultDirectory(root, env),
  });
  const gateway = productExecutable(root, "mcu-gateway", env);
  for (const [setting, invalid, expected] of [
    ["MACOS_COMPUTER_USE_GATEWAY_RUNTIME", "legacy", "must be rust"],
    ["MACOS_COMPUTER_USE_RUST_SERVER", gateway, "bundled mcu-server"],
  ] as const) {
    const refused = Bun.spawnSync([gateway, "--status"], {
      env: { ...env, [setting]: invalid },
    });
    assert.equal(refused.exitCode, 78, refused.stderr.toString());
    assert.ok(
      refused.stderr.toString().includes(expected),
      refused.stderr.toString(),
    );
    records.push({ invalidGatewaySettingRefused: setting });
  }
  fixture = await startFixture(await buildFixture(root), directory);
  const [a, b] = await Promise.all([openSession(), openSession()]);
  assert.equal(a.daemonPid, b.daemonPid, "concurrent startup uses one daemon");
  assert.notEqual(
    a.serverPid,
    b.serverPid,
    "sessions have independent servers",
  );
  assert.equal((await stat(gatewayDir)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(resolve(gatewayDir, "ipc.sock"))).mode & 0o777,
    0o600,
  );
  const app = String(fixture.pid);
  const observeButton = async () => {
    const observed = await call("macos_observe", {
      session_id: a.session_id,
      app,
    });
    const data = rustObservation<{
      observationId: string;
      elements: { id: string; role: string; title?: string }[];
    }>(observed.result);
    const button = data.elements.find(
      (item) => item.role === "AXButton" && item.title === "Increment",
    );
    assert.ok(button, "fixture increment button");
    return { app, observationId: data.observationId, elementId: button.id };
  };
  const target = await observeButton();
  const initialClicks = (await fixture.state()).clicks;
  assert.equal(typeof initialClicks, "number");
  const foreign = await call("macos_click", {
    session_id: b.session_id,
    ...target,
  });
  assert.equal(foreign.result.isError, true, foreign.text);
  assert.match(foreign.text, /stale_observation/);
  assert.equal((await fixture.state()).clicks, initialClicks);
  const ownerClick = await call("macos_click", {
    session_id: a.session_id,
    ...target,
  });
  assert.ok(!ownerClick.result.isError, ownerClick.text);
  const clicked = await fixture.until(
    (state) => state.clicks === Number(initialClicks) + 1,
  );
  assert.ok(
    clicked,
    "only the owner can act on its observation, across proxy reconnects",
  );

  // A real file wait holds A's queue. Its first progress notification proves dispatch before
  // we issue the cancelled click. B can make an independent call while A remains blocked.
  const queuedTarget = await observeButton();
  const release = resolve(directory, "release-queue");
  let signalProgress!: () => void;
  const progressing = new Promise<void>((done) => {
    signalProgress = done;
  });
  const held = call(
    "macos_wait",
    {
      session_id: a.session_id,
      conditions: [{ kind: "file", path: release, state: "exists" }],
      timeoutMs: 20_000,
      observe: false,
    },
    signalProgress,
  );
  try {
    await Promise.race([
      progressing,
      held.then((result) => {
        throw new Error(`holding wait ended before progress: ${result.text}`);
      }),
    ]);
    const independent = await listApps(b.session_id);
    assert.ok(!independent.result.isError, independent.text);
    const cancelled = new Client({ name: "gateway-cancel-e2e", version: "1" });
    try {
      await cancelled.connect(
        new StdioClientTransport({
          command: gatewayCommand,
          args: gatewayArgs,
          env,
          stderr: "pipe",
        }),
      );
      await assert.rejects(
        cancelled.callTool(
          {
            name: "macos_click",
            arguments: { session_id: a.session_id, ...queuedTarget },
          },
          { timeout: 100 },
        ),
        /timed out/i,
      );
    } finally {
      await cancelled.close();
    }
  } finally {
    await writeFile(release, "ready");
    const released = await held;
    assert.ok(!released.result.isError, released.text);
  }
  // Drain A's queue before reading the fixture. Reusing the same ID proves the
  // cancelled target was actionable and that the abandoned request never consumed it.
  const drained = await listApps(a.session_id);
  assert.ok(!drained.result.isError, drained.text);
  assert.equal((await fixture.state()).clicks, clicked.clicks);
  const nextClick = await call("macos_click", {
    session_id: a.session_id,
    ...queuedTarget,
  });
  assert.ok(!nextClick.result.isError, nextClick.text);
  assert.ok(
    await fixture.until((state) => state.clicks === Number(clicked.clicks) + 1),
  );
  records.push({
    crossSessionObservationRefused: true,
    cancelledQueuedClickRefused: true,
  });
  const ended = await call("turn_ended", { session_id: a.session_id });
  assert.ok(!ended.result.isError, ended.text);
  process.kill(a.serverPid, 0);
  const unknown = await listApps(randomUUID());
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.text, /session_not_found/);
  const missing = await call("macos_list_apps");
  assert.ok(missing.result.isError, missing.text);
  {
    // Failure: gateway budgets only timeout_ms and cuts off native timeoutMs at 35 seconds.
    // A real native wait must survive both the daemon and proxy deadlines and return its match.
    const marker = resolve(directory, "delayed-file");
    const writer = new Promise<void>((resolveWrite, rejectWrite) => {
      setTimeout(
        () => void writeFile(marker, "ready").then(resolveWrite, rejectWrite),
        42000,
      );
    });
    try {
      // The proxy relays the session server's progress (docs/features/protocol.md, item 9).
      const notes: Note[] = [];
      const waited = await call(
        "macos_wait",
        {
          session_id: a.session_id,
          conditions: [{ kind: "file", path: marker, state: "exists" }],
          timeoutMs: 55000,
          observe: false,
        },
        (note) => notes.push(note),
      );
      assert.ok(!waited.result.isError, waited.text);
      assert.equal(JSON.parse(waited.text).data.matched, true);
      records.push({ nativeWaitBeyondGatewayDefault: true });
      // ~29 at one per second, then one per 5 s after 30 s, over a 42 s wait.
      assert.ok(
        notes.length >= 25 && notes.length <= 40,
        `${notes.length} relayed notifications`,
      );
      for (const [index, note] of notes.entries()) {
        assert.equal(note.total, 55, "total is the wait's timeout in seconds");
        assert.match(note.message ?? "", /^macos_wait: /);
        if (index > 0) {
          const previous = notes[index - 1] as Note;
          assert.ok(
            note.progress > previous.progress,
            "relayed progress increases",
          );
          assert.ok(
            note.at - previous.at >= (previous.at > 32000 ? 4000 : 700),
            `gap ${note.at - previous.at} ms at ${previous.at} ms`,
          );
        }
      }
      records.push({
        relayedProgress: notes.length,
        first: notes[0],
        last: notes.at(-1),
      });
    } finally {
      await writer;
    }
  }
  await call("session_close", { session_id: a.session_id });
  assert.throws(() => process.kill(a.serverPid, 0), "closed server exited");
  const closed = await listApps(a.session_id);
  assert.ok(closed.result.isError, closed.text);
  assert.match(closed.text, /session_not_found/);
  const remaining = await listApps(b.session_id);
  assert.ok(!remaining.result.isError, remaining.text);
  const extras = [];
  for (let i = 0; i < 7; i++) extras.push(await openSession());
  const full = await call("session_open");
  assert.equal(full.result.isError, true);
  assert.match(full.text, /session limit/);
  const crashed = extras.pop();
  assert.ok(crashed);
  process.kill(crashed.serverPid, "SIGKILL");
  await new Promise((done) => setTimeout(done, 100));
  const dead = await listApps(crashed.session_id);
  assert.equal(dead.result.isError, true);
  assert.match(dead.text, /session_lost/);
  for (const extra of [...extras, crashed])
    await call("session_close", { session_id: extra.session_id });
  // Reconnect after daemon restart must reject the old ID, not create an empty runtime.
  stopGateway();
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(b.daemonPid, 0);
    } catch {
      break;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.throws(() => process.kill(b.daemonPid, 0));
  assert.throws(() => process.kill(b.serverPid, 0));
  const lost = await listApps(b.session_id);
  assert.equal(lost.result.isError, true);
  assert.match(lost.text, /session_not_found/);
  stopGateway();
  await new Promise((done) => setTimeout(done, 250));
  env.MACOS_COMPUTER_USE_GATEWAY_IDLE_MS = "1000";
  const expiring = await openSession();
  await new Promise((done) => setTimeout(done, 2300));
  const expired = await listApps(expiring.session_id);
  assert.equal(expired.result.isError, true);
  assert.match(expired.text, /session_not_found/);
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(expiring.serverPid, 0);
    } catch {
      break;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.throws(
    () => process.kill(expiring.serverPid, 0),
    "expired process exited",
  );
  outcome = "passed";
} finally {
  fixture?.app.kill();
  try {
    stopGateway();
  } catch {}
  const daemonLog = await readFile(
    resolve(gatewayDir, "daemon.log"),
    "utf8",
  ).catch(() => "");
  if (daemonLog) records.push({ daemonLog: daemonLog.slice(-16_000) });
  if (outcome !== "passed" && daemonLog)
    console.error(`gateway daemon log:\n${daemonLog.slice(-8_000)}`);
  const cleanup = cleanupSocketDirectory();
  records.push({ cleanup });
  if (cleanup.outcome !== "passed") outcome = "failed";
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        outcome,
        runtime: "rust",
        gatewayDir,
        records,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, records: records.length, directory }));
  assert.equal(cleanup.outcome, "passed", JSON.stringify(cleanup.pending));
}
