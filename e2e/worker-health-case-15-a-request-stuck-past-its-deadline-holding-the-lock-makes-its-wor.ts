import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import { NativeWorker } from "../src/native.js";
export async function scenario15(suiteContext: {
  sleep: typeof import("./worker-health.js").sleep;
  pid: number;
  until: typeof import("./worker-health.js").until;
  alive: typeof import("./worker-health.js").alive;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  two: Client;
  responsive: string;
  connect: typeof import("./worker-health.js").connect;
  clients: typeof import("./worker-health.js").clients;
}) {
  const { sleep, until, alive, clickIncrement, responsive, connect, clients } =
    suiteContext;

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
      suiteContext.pid,
      "ping answered while the main thread is blocked",
    );
    const stuck = await stalling;
    assert.equal(stuck, "worker_timeout");
    const exited = await until(() => !alive(suiteContext.pid), 20000);
    const exitMs = Date.now() - started;
    assert.equal(exited, true, "worker exited");
    // The watchdog, not the client: the daemon answered ping, so it lived on until 10 s
    // past its 4 s deadline.
    assert.ok(exitMs >= 13000 && exitMs < 25000, `exited after ${exitMs} ms`);
    // A Rust MCP session never moves to another engine: the next worker acts for a client
    // that connects after the old one exited.
    const fresh = await connect("worker-health-after-exit");
    clients.push(fresh);
    const click = await clickIncrement(fresh, responsive);
    assert.equal(click.ok, true, JSON.stringify(click.error));
    return { exitMs };
  } finally {
    native.close();
  }
}
