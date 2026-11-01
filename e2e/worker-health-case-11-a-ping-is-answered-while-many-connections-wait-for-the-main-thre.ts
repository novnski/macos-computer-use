import assert from "node:assert/strict";
import { queryWorker } from "../src/native.js";
import { assertStalledAppHealth } from "./worker-health-diagnostics.js";
export async function scenario11(suiteContext: {
  sendRaw: typeof import("./worker-health.js").sendRaw;
  socket: typeof import("./worker-health.js").socket;
  sleep: typeof import("./worker-health.js").sleep;
  pid: number;
}) {
  const { sendRaw, socket, sleep } = suiteContext;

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
    assert.equal(Number(pong.pid), suiteContext.pid);
    assert.ok(ms < 2000, `ping took ${ms} ms`);
    assertStalledAppHealth(pong, suiteContext.pid);
    return { pingMs: ms, health: pong };
  } finally {
    await sleep(6000);
    stall.destroy();
    for (const connection of waiting) connection.destroy();
  }
}
