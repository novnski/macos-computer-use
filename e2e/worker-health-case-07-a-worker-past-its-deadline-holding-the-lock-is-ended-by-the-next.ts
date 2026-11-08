import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import { NativeWorker, queryWorker } from "../src/native.js";
export async function scenario7(suiteContext: {
  one: Client;
  call: typeof import("./worker-health.js").call;
  lockFile: string;
  sendRaw: typeof import("./worker-health.js").sendRaw;
  socket: typeof import("./worker-health.js").socket;
  sleep: typeof import("./worker-health.js").sleep;
  pid: number;
  connect: typeof import("./worker-health.js").connect;
  otherSocket: typeof import("./worker-health.js").otherSocket;
  clients: typeof import("./worker-health.js").clients;
  workerPid: typeof import("./worker-health.js").workerPid;
  workers: typeof import("./worker-health.js").workers;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  responsive: string;
  until: typeof import("./worker-health.js").until;
  alive: typeof import("./worker-health.js").alive;
}) {
  const {
    sendRaw,
    socket,
    sleep,
    connect,
    otherSocket,
    clients,
    workerPid,
    workers,
    clickIncrement,
    responsive,
    until,
    alive,
  } = suiteContext;

  const three = await connect("worker-health-three", {
    MACOS_COMPUTER_USE_SOCKET_PATH: otherSocket,
  });
  clients.push(three);
  const second = await workerPid(three);
  workers.push(second);
  assert.notEqual(second, suiteContext.pid);

  // Fault only the recorded deadline while a genuine, cooperative native batch owns input.
  // The independent app reader must keep this responsive owner alive despite the overdue row.
  const observed = await suiteContext.call(suiteContext.one, "macos_observe", {
    app: responsive,
  });
  assert.equal(observed.ok, true, JSON.stringify(observed.error));
  const healthyHolding = suiteContext.call(suiteContext.one, "macos_batch", {
    app: responsive,
    observationId: observed.data.observationId,
    steps: [{ type: "wait", ms: 3000 }],
  });
  let healthyRefusal: unknown;
  try {
    await sleep(500);
    const row = JSON.parse(await readFile(suiteContext.lockFile, "utf8"));
    assert.equal(Number(row.pid), suiteContext.pid);
    assert.ok(
      row.owner?.executable?.inode > 0,
      "real loaded executable vnode was recorded",
    );
    assert.ok(
      row.owner?.endpoint?.inode > 0,
      "real bound health socket was recorded",
    );
    await writeFile(
      suiteContext.lockFile,
      JSON.stringify({ ...row, deadline: 0 }),
    );
    const denied = await clickIncrement(three, responsive);
    assert.equal(denied.error?.code, "action_busy", JSON.stringify(denied));
    const health = await queryWorker("ping", socket, 2000);
    assert.equal(
      Number(health.pid),
      suiteContext.pid,
      "healthy overdue owner survives recovery",
    );
    assert.equal(await workerPid(suiteContext.one), suiteContext.pid);
    healthyRefusal = { error: denied.error, health };
  } finally {
    const completed = await healthyHolding;
    assert.equal(completed.ok, true, JSON.stringify(completed.error));
  }
  // A request that holds the lock with a 2 s deadline, sent the way a client without the
  // gateway's checks sends it; then that worker is stopped, so its watchdog cannot run.
  // Rust MCP clients reach the engine directly, so start this socket's worker daemon first
  // (the native client launches it on demand) and confirm it serves this same worker.
  const starter = new NativeWorker();
  try {
    const served = await starter.request("ping");
    assert.equal(Number(served.pid), suiteContext.pid, JSON.stringify(served));
  } finally {
    starter.close();
  }
  const raw = sendRaw(socket, {
    id: 1,
    method: "e2e_stall",
    ms: 60000,
    deadlineMs: 2000,
  });
  // A stall that holds the lock answers nothing until it ends; an early line is its refusal.
  let rawReply = "";
  raw.on("data", (chunk) => {
    rawReply = `${rawReply}${chunk}`.slice(0, 4000);
  });
  // The daemon builds a session for the raw connection before it runs the request, so wait
  // (passively) until the stall really holds the lock instead of assuming a fixed delay.
  let lastRow = "";
  const holdingRow = async () => {
    try {
      lastRow = await readFile(suiteContext.lockFile, "utf8");
      const row = JSON.parse(lastRow);
      return row.method === "e2e_stall" && Number(row.pid) === suiteContext.pid;
    } catch {
      return false;
    }
  };
  let holding = false;
  const holdDeadline = Date.now() + 10_000;
  while (!holding && Date.now() < holdDeadline) {
    holding = await holdingRow();
    if (!holding) await sleep(50);
  }
  assert.ok(
    holding,
    `e2e_stall never held the lock: ${JSON.stringify({ rawReply, lastRow })}`,
  );
  process.kill(suiteContext.pid, "SIGSTOP");
  try {
    const busy = await clickIncrement(three, responsive);
    assert.equal(
      busy.error?.code,
      "action_busy",
      JSON.stringify({ busy, rawReply }),
    );
    assert.equal(busy.error?.details?.holderPid, suiteContext.pid);
    assert.equal(busy.error?.details?.method, "e2e_stall");
    // Past the deadline plus the 10 s grace, the holder counts as abandoned.
    await sleep(12500);
    const started = Date.now();
    const click = await clickIncrement(three, responsive);
    raw.destroy();
    assert.equal(click.ok, true, JSON.stringify(click.error));
    assert.equal(
      await until(() => !alive(suiteContext.pid), 2000),
      true,
      "holder ended",
    );
    return {
      healthyRefusal,
      busy: busy.error?.details,
      clickMs: Date.now() - started,
      ended: suiteContext.pid,
    };
  } catch (error) {
    // Never leave this case's stopped test worker behind: later cases would talk to it and
    // fail for this case's reason. It is ended exactly as a passing run ends it.
    raw.destroy();
    if (alive(suiteContext.pid)) process.kill(suiteContext.pid, "SIGKILL");
    await until(() => !alive(suiteContext.pid), 5000);
    throw error;
  }
}
