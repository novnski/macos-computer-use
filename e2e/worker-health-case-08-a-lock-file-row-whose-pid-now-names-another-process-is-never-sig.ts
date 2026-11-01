import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario8(suiteContext: {
  workers: typeof import("./worker-health.js").workers;
  lockFile: typeof import("./worker-health.js").lockFile;
  sleep: typeof import("./worker-health.js").sleep;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  one: Client;
  responsive: string;
  alive: typeof import("./worker-health.js").alive;
}) {
  const { workers, lockFile, sleep, clickIncrement, one, responsive, alive } =
    suiteContext;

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
}
