// Retained real-worker fault assertions share the parent suite's native fixtures and artifact.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { NativeWorker, queryWorker } from "../src/native.js";
import type { RunningFixture } from "./native-fixture.js";

// biome-ignore lint/suspicious/noExplicitAny: native tool rows are dynamic assertion inputs.
type Json = any;
type Reply = {
  ok: boolean;
  data: Record<string, Json>;
  error?: { code: string; message: string; details?: Record<string, Json> };
  ms: number;
};
type Context = {
  check: (name: string, body: () => Promise<unknown>) => Promise<void>;
  call: (
    client: Client,
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<Reply>;
  workerPid: (client: Client) => Promise<number>;
  clickIncrement: (client: Client, app: string) => Promise<Reply>;
  one: Client;
  two: Client;
  responsive: string;
  pid: number;
  other: RunningFixture | undefined;
  alive: (pid: number) => boolean;
  until: (condition: () => boolean, timeout: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<unknown>;
};
export async function verifyWorkerDiagnostics(context: Context) {
  const {
    check,
    call,
    workerPid,
    clickIncrement,
    one,
    two,
    responsive,
    pid,
    other,
    alive,
    until,
    sleep,
  } = context;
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
}

export async function verifyAppHealth(
  socket: string,
  dir: string,
  pid: number,
  sleep: (ms: number) => Promise<unknown>,
): Promise<string> {
  // These are app-owned engine facts. A transport that only fabricates a PID cannot pass.
  let initialHealth = await queryWorker("ping", socket, 2000);
  const healthReadyDeadline = Date.now() + 5000;
  while (
    typeof initialHealth.mainQueueHeartbeatAgeMs !== "number" &&
    Date.now() < healthReadyDeadline
  ) {
    await sleep(50);
    initialHealth = await queryWorker("ping", socket, 2000);
  }
  assert.equal(Number(initialHealth.pid), pid);
  assert.ok(Number(initialHealth.processStart) > 0);
  assert.equal(typeof initialHealth.instanceId, "string");
  assert.equal(typeof initialHealth.mainQueueHeartbeatAgeMs, "number");
  assert.ok(Array.isArray(initialHealth.activeRequests));
  assert.equal(typeof initialHealth.actionLockPath, "string");
  const lockFile = String(initialHealth.actionLockPath);
  await writeFile(
    resolve(dir, "health.json"),
    JSON.stringify(initialHealth, null, 2),
  );

  return lockFile;
}

export function assertStalledAppHealth(
  pong: Record<string, unknown>,
  pid: number,
) {
  assert.ok(Number(pong.mainQueueHeartbeatAgeMs) >= 300, JSON.stringify(pong));
  assert.ok(
    (pong.activeRequests as Json[]).some(
      (request) =>
        request.method === "e2e_stall" &&
        request.holdsActionLock &&
        request.mainQueueStallRunning,
    ),
    JSON.stringify(pong),
  );
  assert.equal(Number((pong.actionHolder as Json)?.holderPid), pid);
}
