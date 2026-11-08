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
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { verifyGatewayDefaultDirectory } from "./gateway-default-directory.js";
import { gatewayDir as gatewayDirectory, socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
// Sessions reach the worker in both modes (turn_ended clears its feedback): always the staged test
// worker on this run's private socket, never the user's own (docs/FAILURE-CONTRACT.md).
await stageTestWorker(root);
if (process.argv.includes("--native"))
  process.env.MACOS_COMPUTER_USE_WORKER_MODE = "stdio";
const directory = resolve(root, `artifacts/gateway-${Date.now()}`);
const gatewayDir = gatewayDirectory();
await mkdir(directory, { recursive: true });
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir,
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
} as Record<string, string>;
const rustGateway = productRuntime() === "rust";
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
  notes?: Note[],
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
        ...(notes
          ? {
              onprogress: (value: Omit<Note, "at">) =>
                notes.push({ at: Date.now() - started, ...value }),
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
try {
  if (rustGateway)
    records.push({
      defaultDirectory: await verifyGatewayDefaultDirectory(root, env),
    });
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
  const js = async (session_id: string, code: string, timeout_ms = 5000) =>
    call("js", { session_id, code, timeout_ms });
  await js(a.session_id, 'var browser = await cua.getBrowser({id:"chrome"});');
  await js(b.session_id, 'var browser = await cua.getBrowser({id:"chrome"});');
  const first = await js(
    a.session_id,
    "var retained = {value: 41}; nodeRepl.write(JSON.stringify({pid:process.pid, value:retained.value}));",
  );
  assert.ok(!first.result.isError, first.text);
  const firstData = JSON.parse(first.text);
  const second = await js(
    a.session_id,
    "retained.value++; nodeRepl.write(JSON.stringify({pid:process.pid, value:retained.value}));",
  );
  assert.deepEqual(JSON.parse(second.text), { pid: firstData.pid, value: 42 });
  assert.equal(
    (await js(b.session_id, "nodeRepl.write(typeof retained)")).text,
    "undefined",
  );
  await Promise.all([
    js(
      a.session_id,
      "await new Promise(r=>setTimeout(r,150)); retained.value++;",
    ),
    js(a.session_id, "retained.value++;"),
  ]);
  assert.equal(
    (await js(a.session_id, "nodeRepl.write(retained.value)")).text,
    "44",
  );
  // A caller that cancels while waiting in the session queue must not mutate later.
  const held = js(a.session_id, "await new Promise(r=>setTimeout(r,2000));");
  await new Promise((done) => setTimeout(done, 200));
  const cancelled = new Client({ name: "gateway-cancel-e2e", version: "1" });
  await cancelled.connect(
    new StdioClientTransport({
      command: gatewayCommand,
      args: gatewayArgs,
      env,
      stderr: "pipe",
    }),
  );
  try {
    await assert.rejects(
      cancelled.callTool(
        {
          name: "js",
          arguments: { session_id: a.session_id, code: "retained.value=999" },
        },
        { timeout: 80 },
      ),
      /timed out/i,
    );
  } finally {
    await cancelled.close();
  }
  await held;
  assert.equal(
    (await js(a.session_id, "nodeRepl.write(retained.value)")).text,
    "44",
    "cancelled queued action was never dispatched",
  );
  records.push({ cancelledQueuedActionRefused: true });
  await call("turn_ended", { session_id: a.session_id });
  assert.equal(
    (await js(a.session_id, "nodeRepl.write(retained.value)")).text,
    "44",
    "turn end preserves state",
  );
  await call("js_reset", { session_id: a.session_id });
  await js(a.session_id, 'var browser = await cua.getBrowser({id:"chrome"});');
  const reset = JSON.parse(
    (
      await js(
        a.session_id,
        "nodeRepl.write(JSON.stringify({pid:process.pid,value:typeof retained}));",
      )
    ).text,
  );
  assert.equal(reset.value, "undefined");
  if (rustGateway) {
    // The Rust evaluator runs inside the session's own mcu-server: reset starts a new evaluator
    // generation in that live process (docs/features/rust-session-runtime.md). The legacy Node
    // evaluator was a child process, whose exit the branch below proves.
    assert.equal(firstData.pid, a.serverPid, "evaluator runs in the session");
    assert.equal(reset.pid, a.serverPid, "reset keeps the session server");
    process.kill(a.serverPid, 0);
  } else {
    assert.notEqual(reset.pid, firstData.pid);
    assert.throws(() => process.kill(firstData.pid, 0), "old evaluator exited");
  }
  const unknown = await js(randomUUID(), 'throw new Error("must not execute")');
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.text, /session_not_found/);
  const missing = await call("js", {
    code: 'nodeRepl.write("no implicit session")',
  });
  assert.equal(missing.result.isError, true);
  if (process.argv.includes("--native")) {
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
        notes,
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
  assert.equal((await js(a.session_id, "1")).result.isError, true);
  assert.equal(
    (await js(b.session_id, 'nodeRepl.write("second session alive")')).text,
    "second session alive",
  );
  const extras = [];
  for (let i = 0; i < 7; i++) extras.push(await openSession());
  const full = await call("session_open");
  assert.equal(full.result.isError, true);
  assert.match(full.text, /session limit/);
  const crashed = extras.pop();
  assert.ok(crashed);
  process.kill(crashed.serverPid, "SIGKILL");
  await new Promise((done) => setTimeout(done, 100));
  const dead = await js(
    crashed.session_id,
    'nodeRepl.write("must not execute")',
  );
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
  const lost = await js(b.session_id, 'nodeRepl.write("must not execute")');
  assert.equal(lost.result.isError, true);
  assert.match(lost.text, /session_not_found/);
  stopGateway();
  await new Promise((done) => setTimeout(done, 250));
  env.MACOS_COMPUTER_USE_GATEWAY_IDLE_MS = "1000";
  const expiring = await openSession();
  await new Promise((done) => setTimeout(done, 2300));
  const expired = await js(
    expiring.session_id,
    'nodeRepl.write("must not execute")',
  );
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
  // The sessions' daemon worker (without --native); the socket helper ends it if it stays.
  await queryWorker(
    "shutdown_if_idle",
    env.MACOS_COMPUTER_USE_SOCKET_PATH,
  ).catch(() => {});
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        outcome,
        runtime: rustGateway ? "rust" : "typescript",
        gatewayDir,
        records,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, records: records.length, directory }));
}
