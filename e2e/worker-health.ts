// Worker health E2E (docs/features/worker-health.md): an app that stops answering Accessibility,
// and a worker that stops answering its clients (MacArena efddc032). Drives the real MCP server,
// the gateway's native client and private signed worker daemons against two instances of the
// native fixture; one of them, and later the worker itself, is stopped with SIGSTOP.
// Repeat: bun run build && bun e2e/worker-health.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  buildFixture,
  type RunningFixture,
  startFixture,
} from "./native-fixture.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";
import { scenario1 } from "./worker-health-case-01-an-observe-of-an-app-that-stopped-answering-returns-app-unrespon.js";
import { scenario2 } from "./worker-health-case-02-a-paired-observe-of-a-stopped-app-ends-within-its-budget-and-let.js";
import { scenario3 } from "./worker-health-case-03-a-pane-that-answers-slowly-on-its-first-read-is-read-and-the-app.js";
import { scenario4 } from "./worker-health-case-04-a-pane-that-does-not-answer-is-left-out-and-the-rest-of-the-tree.js";
import { scenario5 } from "./worker-health-case-05-an-action-whose-screenshot-fails-returns-no-observation-that-no-.js";
import { scenario6 } from "./worker-health-case-06-action-busy-names-the-request-holding-the-lock-its-client-and-ho.js";
import { scenario7 } from "./worker-health-case-07-a-worker-past-its-deadline-holding-the-lock-is-ended-by-the-next.js";
import { scenario8 } from "./worker-health-case-08-a-lock-file-row-whose-pid-now-names-another-process-is-never-sig.js";
import { scenario9 } from "./worker-health-case-09-a-daemon-that-stops-answering-is-ended-after-a-timeout-and-the-n.js";
import { scenario10 } from "./worker-health-case-10-a-daemon-that-times-out-a-request-but-answers-ping-is-kept.js";
import { scenario11 } from "./worker-health-case-11-a-ping-is-answered-while-many-connections-wait-for-the-main-thre.js";
import { scenario12 } from "./worker-health-case-12-an-element-with-a-frame-that-is-not-finite-hangs-neither-an-obse.js";
import { scenario13 } from "./worker-health-case-13-a-result-with-numbers-json-cannot-hold-is-answered-with-them-as-.js";
import { scenario14 } from "./worker-health-case-14-a-request-that-raises-an-objective-c-exception-is-answered-and-r.js";
import { scenario15 } from "./worker-health-case-15-a-request-stuck-past-its-deadline-holding-the-lock-makes-its-wor.js";
import { verifyAppHealth } from "./worker-health-diagnostics.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(root, `artifacts/worker-health-${Date.now()}`);
await mkdir(dir, { recursive: true });
export let socket: string;
// The shared action lock every worker of this user takes (native/Worker.swift withActionLock).
export let lockFile = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/action.lock",
);
export let otherSocket: string;
export let env: Record<string, string>;

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.
export type Json = any;
export type Result = {
  ok: boolean;
  data: Record<string, Json>;
  error?: { code: string; message: string; details?: Record<string, Json> };
  ms: number;
};
export const checks: {
  name: string;
  ok: boolean;
  ms: number;
  details?: unknown;
  error?: string;
}[] = [];

export async function connect(
  name: string,
  extra: Record<string, string> = {},
) {
  const client = new Client({ name, version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", { ...env, ...extra }),
      stderr: "pipe",
    }),
  );
  return client;
}
export async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const started = Date.now();
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 240000 },
  );
  const structured = result.structuredContent as
    | { ok: boolean; data?: Json; error?: Result["error"] }
    | undefined;
  let parsed = structured;
  const content = result.content as { type: string; text?: string }[];
  if (!parsed && content[0]?.type === "text") {
    try {
      parsed = JSON.parse(content[0].text ?? "");
    } catch {}
  }
  return {
    ok: parsed?.ok ?? !result.isError,
    data: parsed?.data ?? {},
    error: parsed?.error,
    ms: Date.now() - started,
  };
}
export async function check(name: string, body: () => Promise<unknown>) {
  const started = Date.now();
  try {
    const details = await body();
    checks.push({ name, ok: true, ms: Date.now() - started, details });
  } catch (error) {
    checks.push({
      name,
      ok: false,
      ms: Date.now() - started,
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
export async function until(predicate: () => boolean, ms: number) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await sleep(100);
  return predicate();
}
/** Where a worker spends its time, kept in the artifact when a check fails. */
export function sample(pid: number, label: string) {
  if (!alive(pid)) return undefined;
  const file = resolve(dir, `sample-${label}.txt`);
  spawnSync("/usr/bin/sample", [String(pid), "1", "-file", file], {
    stdio: "ignore",
    timeout: 15000,
  });
  return file;
}
/** One raw request on a daemon socket, the way a client without the gateway's checks sends it. */
export function sendRaw(path: string, request: Record<string, unknown>) {
  const connection = createConnection(path);
  connection.on("error", () => {});
  connection.write(`${JSON.stringify(request)}\n`);
  return connection;
}
export async function workerPid(client: Client) {
  const permissions = await call(client, "macos_permissions");
  const pid = Number(permissions.data.pid);
  assert.ok(pid > 0, JSON.stringify(permissions));
  return pid;
}
/** Observes the responsive fixture and clicks its Increment button. */
export async function clickIncrement(client: Client, app: string) {
  const o = await call(client, "macos_observe", {
    app,
    filter: "interactive",
  });
  assert.equal(o.ok, true, JSON.stringify(o.error));
  const button = (o.data.elements ?? []).find(
    (row: Json) => row.role === "AXButton" && row.title === "Increment",
  );
  assert.ok(button, "Increment button");
  return call(client, "macos_click", {
    observationId: o.data.observationId,
    elementId: button.elementId,
  });
}

export let fixtureApp: string;
export let stopped: RunningFixture | undefined;
export let other: RunningFixture | undefined;
export const clients: Client[] = [];
export const workers: number[] = [];
export let outcome = "failed";
let suiteError: string | undefined;
try {
  socket = socketPath();
  otherSocket = socketPath("v.sock");
  env = {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  } as Record<string, string>;
  // The native client must reach the same worker and report stalled requests promptly.
  Object.assign(process.env, env, {
    MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS: "4000",
  });
  fixtureApp = await buildFixture(root);
  stopped = await startFixture(fixtureApp, resolve(dir, "stopped"));
  other = await startFixture(fixtureApp, resolve(dir, "other"));
  let one = await connect("worker-health-one");
  let two = await connect("worker-health-two");
  clients.push(one, two);
  const target = String(stopped.pid);
  const responsive = String(other.pid);
  let pid = await workerPid(one);
  workers.push(pid);
  lockFile = await verifyAppHealth(socket, dir, pid, sleep);
  const baseline = await call(one, "macos_observe", { app: target });
  assert.equal(baseline.ok, true, JSON.stringify(baseline.error));

  // ---- An app that stops answering Accessibility (items 1-5) ----
  process.kill(stopped.pid, "SIGSTOP");
  await check(
    "an observe of an app that stopped answering returns app_unresponsive within seconds",
    async () =>
      scenario1({
        call,
        one,
        target,
        sample,
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
      }),
  );
  await check(
    "a paired observe of a stopped app ends within its budget and lets go of the action lock",
    async () =>
      scenario2({ call, one, target, clickIncrement, two, responsive }),
  );
  process.kill(stopped.pid, "SIGCONT");
  await check("the app answers again after it resumes", async () => {
    const result = await call(one, "macos_observe", { app: target });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.data.appUnresponsive, undefined);
    return { ms: result.ms };
  });

  await check(
    "a pane that answers slowly on its first read is read, and the app is not unresponsive",
    async () =>
      scenario3({
        get stopped() {
          return stopped;
        },
        set stopped(value) {
          stopped = value;
        },
        call,
        one,
        target,
      }),
  );
  await check(
    "a pane that does not answer is left out and the rest of the tree is read",
    async () =>
      scenario4({
        get stopped() {
          return stopped;
        },
        set stopped(value) {
          stopped = value;
        },
        sleep,
        call,
        one,
        target,
      }),
  );

  await check(
    "an action whose screenshot fails returns no observation that no longer works",
    async () =>
      scenario5({
        call,
        one,
        target,
        get stopped() {
          return stopped;
        },
        set stopped(value) {
          stopped = value;
        },
      }),
  );

  // ---- action_busy names its holder (item 9) ----
  await check(
    "action_busy names the request holding the lock, its client and how long",
    async () =>
      scenario6({
        call,
        one,
        responsive,
        sleep,
        clickIncrement,
        two,
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
      }),
  );

  // ---- A lock held by a worker no client owns any more (item 10) ----
  await check(
    "a worker past its deadline holding the lock is ended by the next worker that needs it",
    async () =>
      scenario7({
        one,
        call,
        lockFile,
        sendRaw,
        socket,
        sleep,
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
        connect,
        otherSocket,
        clients,
        workerPid,
        workers,
        clickIncrement,
        responsive,
        until,
        alive,
      }),
  );
  // A Rust MCP server's session is bound to one engine and never moves to another. When a case
  // ends that engine, its clients reconnect; the new servers launch or join the fresh worker.
  const reconnectIfEnded = async (engine: number) => {
    if (alive(engine)) return;
    for (const ended of [one, two]) await ended.close().catch(() => {});
    one = await connect("worker-health-one");
    two = await connect("worker-health-two");
    clients.push(one, two);
  };
  await reconnectIfEnded(pid);
  await check(
    "a lock-file row whose pid now names another process is never signaled",
    async () =>
      scenario8({
        workers,
        lockFile,
        sleep,
        clickIncrement,
        one,
        responsive,
        alive,
      }),
  );
  // Clients of the ended daemon start a new one with their next request.
  pid = await workerPid(one);
  workers.push(pid);

  // ---- A worker that stops answering its clients (items 7 and 8) ----
  await check(
    "a daemon that stops answering is ended after a timeout and the next request starts a new one",
    async () =>
      scenario9({
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
        alive,
        workers,
      }),
  );
  await reconnectIfEnded(pid);
  pid = await workerPid(one);
  await check(
    "a daemon that times out a request but answers ping is kept",
    async () =>
      scenario10({
        dir,
        sleep,
        alive,
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
        workerPid,
        one,
      }),
  );
  // Every connection has its own reader thread: readers waiting for the main thread cannot keep
  // a new connection's ping from being answered (worker-health.md, item 13).
  await check(
    "a ping is answered while many connections wait for the main thread",
    async () =>
      scenario11({
        sendRaw,
        socket,
        sleep,
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
      }),
  );
  // ---- A reply JSON cannot hold, and an Objective-C exception (item 17; BENCHMARK item 100) ----
  await check(
    "an element with a frame that is not finite hangs neither an observe nor a paired read",
    async () =>
      scenario12({
        get other() {
          return other;
        },
        set other(value) {
          other = value;
        },
        call,
        one,
        responsive,
        clickIncrement,
        two,
      }),
  );
  await check(
    "a result with numbers JSON cannot hold is answered with them as null, counted",
    async () => scenario13({}),
  );
  await check(
    "a request that raises an Objective-C exception is answered and releases the lock and the read budget",
    async () =>
      scenario14({ workerPid, one, call, responsive, clickIncrement, two }),
  );
  await check(
    "a request stuck past its deadline holding the lock makes its worker exit",
    async () =>
      scenario15({
        sleep,
        get pid() {
          return pid;
        },
        set pid(value) {
          pid = value;
        },
        until,
        alive,
        clickIncrement,
        two,
        responsive,
        connect,
        clients,
      }),
  );
  outcome = checks.every((item) => item.ok) ? "passed" : "failed";
} catch (error) {
  suiteError = error instanceof Error ? error.message : String(error);
} finally {
  try {
    if (stopped) process.kill(stopped.pid, "SIGCONT");
  } catch {}
  for (const pid of workers)
    try {
      process.kill(pid, "SIGCONT");
    } catch {}
  stopped?.app.kill();
  other?.app.kill();
  for (const client of clients) await client.close().catch(() => {});
  for (const pid of workers) if (alive(pid)) process.kill(pid, "SIGTERM");
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ outcome, checks, error: suiteError }, null, 2),
  );
  for (const item of checks.filter((entry) => !entry.ok))
    console.error(`FAIL ${item.name}\n${item.error}`);
  console.log(
    JSON.stringify({
      passed: outcome === "passed",
      counts: {
        passed: checks.filter((item) => item.ok).length,
        failed: checks.filter((item) => !item.ok).length,
      },
      error: suiteError,
      artifact: dir,
    }),
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
