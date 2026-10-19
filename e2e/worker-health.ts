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
import { NativeWorker, queryWorker } from "../src/native.js";
import {
  buildFixture,
  type RunningFixture,
  startFixture,
} from "./native-fixture.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/worker-health-${Date.now()}`);
await mkdir(dir, { recursive: true });
const socket = socketPath();
// The shared action lock every worker of this user takes (native/Worker.swift withActionLock).
const lockFile = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/action.lock",
);
const otherSocket = socketPath("v.sock");
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socket,
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;
// The gateway's own native client in this process talks to the same private daemon, with a short
// transport timeout so a stuck request times out in seconds (worker-health.md, item 12).
Object.assign(process.env, env, {
  MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS: "4000",
});

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.
type Json = any;
type Result = {
  ok: boolean;
  data: Record<string, Json>;
  error?: { code: string; message: string; details?: Record<string, Json> };
  ms: number;
};
const checks: {
  name: string;
  ok: boolean;
  ms: number;
  details?: unknown;
  error?: string;
}[] = [];

async function connect(name: string, extra: Record<string, string> = {}) {
  const client = new Client({ name, version: "0.1.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env: { ...env, ...extra },
    }),
  );
  return client;
}
async function call(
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
async function check(name: string, body: () => Promise<unknown>) {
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
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(predicate: () => boolean, ms: number) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await sleep(100);
  return predicate();
}
/** Where a worker spends its time, kept in the artifact when a check fails. */
function sample(pid: number, label: string) {
  if (!alive(pid)) return undefined;
  const file = resolve(dir, `sample-${label}.txt`);
  spawnSync("/usr/bin/sample", [String(pid), "1", "-file", file], {
    stdio: "ignore",
    timeout: 15000,
  });
  return file;
}
/** One raw request on a daemon socket, the way a client without the gateway's checks sends it. */
function sendRaw(path: string, request: Record<string, unknown>) {
  const connection = createConnection(path);
  connection.on("error", () => {});
  connection.write(`${JSON.stringify(request)}\n`);
  return connection;
}
async function workerPid(client: Client) {
  const permissions = await call(client, "macos_permissions");
  const pid = Number(permissions.data.pid);
  assert.ok(pid > 0, JSON.stringify(permissions));
  return pid;
}
/** Observes the responsive fixture and clicks its Increment button. */
async function clickIncrement(client: Client, app: string) {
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

const fixtureApp = await buildFixture(root);
let stopped: RunningFixture | undefined;
let other: RunningFixture | undefined;
const clients: Client[] = [];
const workers: number[] = [];
let outcome = "failed";
try {
  stopped = await startFixture(fixtureApp, resolve(dir, "stopped"));
  other = await startFixture(fixtureApp, resolve(dir, "other"));
  const one = await connect("worker-health-one");
  const two = await connect("worker-health-two");
  clients.push(one, two);
  const target = String(stopped.pid);
  const responsive = String(other.pid);
  let pid = await workerPid(one);
  workers.push(pid);
  const baseline = await call(one, "macos_observe", { app: target });
  assert.equal(baseline.ok, true, JSON.stringify(baseline.error));

  // ---- An app that stops answering Accessibility (items 1-5) ----
  process.kill(stopped.pid, "SIGSTOP");
  await check(
    "an observe of an app that stopped answering returns app_unresponsive within seconds",
    async () => {
      const result = await call(one, "macos_observe", { app: target });
      if (result.ms > 10000) sample(pid, "observe");
      assert.equal(
        result.error?.code,
        "app_unresponsive",
        JSON.stringify(result),
      );
      assert.ok(result.ms < 10000, `took ${result.ms} ms`);
      return { ms: result.ms, details: result.error?.details };
    },
  );
  await check(
    "a paired observe of a stopped app ends within its budget and lets go of the action lock",
    async () => {
      const paired = await call(one, "macos_observe", {
        app: target,
        includeScreenshot: true,
      });
      assert.equal(paired.ok, false, JSON.stringify(paired.data));
      assert.ok(paired.ms < 12000, `took ${paired.ms} ms`);
      const click = await clickIncrement(two, responsive);
      assert.equal(click.ok, true, JSON.stringify(click.error));
      return { paired: { code: paired.error?.code, ms: paired.ms } };
    },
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
    async () => {
      // 1.5 s for the first value read only: slow, not hung (review of 7015789).
      await stopped?.command("slowwindow 1.5 1");
      assert.ok(await stopped?.until((state) => Number(state.slowWindow) > 0));
      const result = await call(one, "macos_observe", { app: target });
      assert.equal(result.ok, true, JSON.stringify(result.error));
      const elements = result.data.elements as Json[];
      assert.ok(
        elements.some((row) => row.description === "Slow Pane"),
        elements.map((row) => `${row.role}:${row.description}`).join(", "),
      );
      assert.equal(
        result.data.appUnresponsive,
        undefined,
        JSON.stringify(result.data.appUnresponsive),
      );
      return { ms: result.ms };
    },
  );
  await check(
    "a pane that does not answer is left out and the rest of the tree is read",
    async () => {
      // 4 s for every value read: longer than the read and its one retry.
      await stopped?.command("slowwindow 4 0");
      await sleep(400);
      const result = await call(one, "macos_observe", { app: target });
      assert.equal(result.ok, true, JSON.stringify(result.error));
      const elements = result.data.elements as Json[];
      const titles = elements.map((row) => `${row.role}:${row.title}`);
      assert.ok(titles.includes("AXButton:Increment"), titles.join(", "));
      assert.equal(
        elements.some((row) => row.description === "Slow Pane"),
        false,
      );
      assert.ok(result.data.appUnresponsive?.timedOutReads >= 1);
      assert.ok(result.ms < 12000, `took ${result.ms} ms`);
      await stopped?.command("closeslow");
      // The app answers the queued reads before it reads its command file again.
      assert.ok(await stopped?.until((state) => state.slowWindow === 0, 20000));
      return { ms: result.ms, appUnresponsive: result.data.appUnresponsive };
    },
  );

  await check(
    "an action whose screenshot fails returns no observation that no longer works",
    async () => {
      // The click works; the paired read after it times out on the slow pane, which replaced
      // the action's next observation (review of 4496d9b).
      const o = await call(one, "macos_observe", { app: target });
      const button = (o.data.elements as Json[]).find(
        (row) => row.role === "AXButton" && row.title === "Increment",
      );
      await stopped?.command("slowwindow 4 0");
      assert.ok(await stopped?.until((state) => Number(state.slowWindow) > 0));
      const click = await call(one, "macos_click", {
        observationId: o.data.observationId,
        elementId: button.elementId,
        includeScreenshot: true,
      });
      await stopped?.command("closeslow");
      assert.ok(await stopped?.until((state) => state.slowWindow === 0, 20000));
      assert.equal(click.ok, true, JSON.stringify(click.error));
      assert.ok(click.data.screenshot?.error?.code, JSON.stringify(click.data));
      assert.equal(click.data.observationId, null, JSON.stringify(click.data));
      assert.equal(click.data.requiresObservation, true);
      return { screenshot: click.data.screenshot, message: click.data.message };
    },
  );

  // ---- action_busy names its holder (item 9) ----
  await check(
    "action_busy names the request holding the lock, its client and how long",
    async () => {
      const o = await call(one, "macos_observe", { app: responsive });
      const holding = call(one, "macos_batch", {
        app: responsive,
        observationId: o.data.observationId,
        steps: [{ type: "wait", ms: 3000 }],
      });
      await sleep(800);
      const click = await clickIncrement(two, responsive);
      const batch = await holding;
      assert.equal(batch.ok, true, JSON.stringify(batch.error));
      assert.equal(click.error?.code, "action_busy", JSON.stringify(click));
      const details = click.error?.details ?? {};
      assert.equal(details.holderPid, pid, JSON.stringify(details));
      assert.equal(details.method, "batch");
      assert.equal(details.client, "worker-health-one");
      assert.ok(details.heldMs >= 0 && details.heldMs < 4000);
      assert.equal(details.overdueMs, undefined);
      return { details, message: click.error?.message };
    },
  );

  // ---- A lock held by a worker no client owns any more (item 10) ----
  await check(
    "a worker past its deadline holding the lock is ended by the next worker that needs it",
    async () => {
      // A request that holds the lock with a 2 s deadline, sent the way a client without the
      // gateway's checks sends it; then that worker is stopped, so its watchdog cannot run.
      const raw = sendRaw(socket, {
        id: 1,
        method: "e2e_stall",
        ms: 60000,
        deadlineMs: 2000,
      });
      await sleep(600);
      process.kill(pid, "SIGSTOP");
      const three = await connect("worker-health-three", {
        MACOS_COMPUTER_USE_SOCKET_PATH: otherSocket,
      });
      clients.push(three);
      const second = await workerPid(three);
      workers.push(second);
      assert.notEqual(second, pid);
      const busy = await clickIncrement(three, responsive);
      assert.equal(busy.error?.code, "action_busy", JSON.stringify(busy));
      assert.equal(busy.error?.details?.holderPid, pid);
      assert.equal(busy.error?.details?.method, "e2e_stall");
      // Past the deadline plus the 10 s grace, the holder counts as abandoned.
      await sleep(12500);
      const started = Date.now();
      const click = await clickIncrement(three, responsive);
      raw.destroy();
      assert.equal(click.ok, true, JSON.stringify(click.error));
      assert.equal(await until(() => !alive(pid), 2000), true, "holder ended");
      return {
        busy: busy.error?.details,
        clickMs: Date.now() - started,
        ended: pid,
      };
    },
  );
  await check(
    "a lock-file row whose pid now names another process is never signaled",
    async () => {
      // A row naming a live worker (the second daemon) with another start time, as a reused
      // pid would leave, and the lock held by a process that is no worker.
      const second = workers[workers.length - 1];
      await writeFile(
        lockFile,
        JSON.stringify({
          pid: second,
          start: 1,
          since: 0,
          deadline: 0,
          method: "stale",
        }),
      );
      const holder = Bun.spawn(
        ["/usr/bin/lockf", "-k", "-t", "0", lockFile, "/bin/sleep", "30"],
        { stdout: "ignore", stderr: "ignore" },
      );
      try {
        await sleep(500);
        // From another worker: client one's daemon (its first one was ended above).
        const busy = await clickIncrement(one, responsive);
        assert.equal(busy.error?.code, "action_busy", JSON.stringify(busy));
        assert.equal(busy.error?.details?.holderPid, undefined);
        await sleep(4500);
        assert.equal(alive(second), true, "the named worker was not signaled");
        return { busy: busy.error?.message };
      } finally {
        holder.kill();
        await holder.exited;
      }
    },
  );
  // Clients of the ended daemon start a new one with their next request.
  pid = await workerPid(one);
  workers.push(pid);

  // ---- A worker that stops answering its clients (items 7 and 8) ----
  await check(
    "a daemon that stops answering is ended after a timeout and the next request starts a new one",
    async () => {
      const native = new NativeWorker();
      try {
        assert.equal((await native.request("ping")).pid, pid);
        process.kill(pid, "SIGSTOP");
        const started = Date.now();
        const timedOut = await native.request("list_apps").then(
          () => "answered",
          (error: { code?: string }) => error.code,
        );
        assert.equal(timedOut, "worker_timeout");
        const next = await native.request("permissions");
        assert.notEqual(Number(next.pid), pid);
        assert.equal(alive(pid), false, "stopped daemon ended");
        workers.push(Number(next.pid));
        return { ms: Date.now() - started, old: pid, new: next.pid };
      } finally {
        native.close();
      }
    },
  );
  pid = await workerPid(one);
  await check(
    "a daemon that times out a request but answers ping is kept",
    async () => {
      const native = new NativeWorker();
      try {
        // A wait longer than the client's 4 s timeout: the client gives up, the daemon is busy
        // but healthy, answers ping, and is not ended.
        const waited = await native
          .request("wait", {
            conditions: [
              {
                kind: "file",
                path: resolve(dir, "never-created"),
                state: "exists",
              },
            ],
            timeoutMs: 8000,
            observe: false,
          })
          .then(
            () => "answered",
            (error: { code?: string }) => error.code,
          );
        assert.equal(waited, "worker_timeout");
        await sleep(7000);
        assert.equal(alive(pid), true, "worker kept");
        assert.equal(await workerPid(one), pid);
        return { waited };
      } finally {
        native.close();
      }
    },
  );
  // Every connection has its own reader thread: readers waiting for the main thread cannot keep
  // a new connection's ping from being answered (worker-health.md, item 13).
  await check(
    "a ping is answered while many connections wait for the main thread",
    async () => {
      const stall = sendRaw(socket, {
        id: 1,
        method: "e2e_stall",
        ms: 6000,
        deadlineMs: 60000,
      });
      const waiting: ReturnType<typeof sendRaw>[] = [];
      try {
        await sleep(300);
        for (let index = 0; index < 70; index++)
          waiting.push(sendRaw(socket, { id: 1, method: "list_apps" }));
        await sleep(500);
        const started = Date.now();
        const pong = await queryWorker("ping", socket, 2000);
        const ms = Date.now() - started;
        assert.equal(Number(pong.pid), pid);
        assert.ok(ms < 2000, `ping took ${ms} ms`);
        return { pingMs: ms };
      } finally {
        await sleep(6000);
        stall.destroy();
        for (const connection of waiting) connection.destroy();
      }
    },
  );
  // ---- A reply JSON cannot hold, and an Objective-C exception (item 17; BENCHMARK item 100) ----
  await check(
    "an element with a frame that is not finite hangs neither an observe nor a paired read",
    async () => {
      await other?.command("nanwindow");
      assert.ok(await other?.until((state) => Number(state.nanWindow) > 0));
      const windowId = Number((await other?.state())?.nanWindow);
      const plain = await call(one, "macos_observe", {
        app: responsive,
        windowId,
      });
      assert.equal(plain.ok, true, JSON.stringify(plain.error));
      const nan = (plain.data.elements as Json[]).find(
        (row) => row.description === "NaN Pane",
      );
      assert.ok(nan, "the NaN Pane is listed");
      assert.equal(nan.bounds, undefined, JSON.stringify(nan));
      const paired = await call(one, "macos_observe", {
        app: responsive,
        windowId,
        includeScreenshot: true,
      });
      assert.equal(paired.ok, true, JSON.stringify(paired.error));
      const click = await clickIncrement(two, responsive);
      assert.equal(click.ok, true, JSON.stringify(click.error));
      await other?.command("closenan");
      return { plainMs: plain.ms, pairedMs: paired.ms };
    },
  );
  await check(
    "a result with numbers JSON cannot hold is answered with them as null, counted",
    async () => {
      const native = new NativeWorker();
      try {
        const reply = await native.request("e2e_nonfinite");
        assert.deepEqual(reply, {
          value: null,
          values: [null, 1.5],
          nonFiniteNumbers: 2,
        });
        return reply;
      } finally {
        native.close();
      }
    },
  );
  await check(
    "a request that raises an Objective-C exception is answered and releases the lock and the read budget",
    async () => {
      const native = new NativeWorker();
      try {
        const current = await workerPid(one);
        const started = Date.now();
        const raised = await native.request("e2e_raise").then(
          () => ({ code: "answered", message: "" }),
          (error: { code?: string; message?: string }) => error,
        );
        const ms = Date.now() - started;
        assert.equal(raised.code, "native_exception", JSON.stringify(raised));
        assert.match(String(raised.message), /e2e_raise/);
        assert.ok(ms < 3000, `answered after ${ms} ms`);
        assert.equal((await native.request("ping")).pid, current);
        // A read budget left open would cut this read short; a held lock would refuse the click.
        const observed = await call(one, "macos_observe", { app: responsive });
        assert.equal(observed.ok, true, JSON.stringify(observed.error));
        assert.ok((observed.data.elements as Json[]).length > 5);
        const click = await clickIncrement(two, responsive);
        assert.equal(click.ok, true, JSON.stringify(click.error));
        return { ms, message: raised.message };
      } finally {
        native.close();
      }
    },
  );
  await check(
    "a request stuck past its deadline holding the lock makes its worker exit",
    async () => {
      const native = new NativeWorker();
      const started = Date.now();
      try {
        // Blocks the main thread holding the lock; the client's 4 s timeout fires, the daemon
        // still answers ping on its reader thread, and its watchdog ends it 10 s past the deadline.
        const pong = new NativeWorker();
        const stalling = native.request("e2e_stall", { ms: 60000 }).then(
          () => "answered",
          (error: { code?: string }) => error.code,
        );
        await sleep(1000);
        const answered = await pong.request("ping").then(
          (reply) => reply.pid,
          (error: { code?: string }) => error.code,
        );
        pong.close();
        assert.equal(
          answered,
          pid,
          "ping answered while the main thread is blocked",
        );
        const stuck = await stalling;
        assert.equal(stuck, "worker_timeout");
        const exited = await until(() => !alive(pid), 20000);
        const exitMs = Date.now() - started;
        assert.equal(exited, true, "worker exited");
        // The watchdog, not the client: the daemon answered ping, so it lived on until 10 s
        // past its 4 s deadline.
        assert.ok(
          exitMs >= 13000 && exitMs < 25000,
          `exited after ${exitMs} ms`,
        );
        const click = await clickIncrement(two, responsive);
        assert.equal(click.ok, true, JSON.stringify(click.error));
        return { exitMs };
      } finally {
        native.close();
      }
    },
  );
  outcome = checks.every((item) => item.ok) ? "passed" : "failed";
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
    JSON.stringify({ outcome, checks }, null, 2),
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
      artifact: dir,
    }),
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
