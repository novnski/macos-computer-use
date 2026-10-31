import assert from "node:assert/strict";
export async function scenario7(suiteContext: {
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

  // A request that holds the lock with a 2 s deadline, sent the way a client without the
  // gateway's checks sends it; then that worker is stopped, so its watchdog cannot run.
  const raw = sendRaw(socket, {
    id: 1,
    method: "e2e_stall",
    ms: 60000,
    deadlineMs: 2000,
  });
  await sleep(600);
  process.kill(suiteContext.pid, "SIGSTOP");
  const three = await connect("worker-health-three", {
    MACOS_COMPUTER_USE_SOCKET_PATH: otherSocket,
  });
  clients.push(three);
  const second = await workerPid(three);
  workers.push(second);
  assert.notEqual(second, suiteContext.pid);
  const busy = await clickIncrement(three, responsive);
  assert.equal(busy.error?.code, "action_busy", JSON.stringify(busy));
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
    busy: busy.error?.details,
    clickMs: Date.now() - started,
    ended: suiteContext.pid,
  };
}
