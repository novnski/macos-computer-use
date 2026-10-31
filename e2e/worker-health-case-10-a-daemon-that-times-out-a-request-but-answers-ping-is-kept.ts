import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { NativeWorker } from "../src/native.js";
export async function scenario10(suiteContext: {
  dir: typeof import("./worker-health.js").dir;
  sleep: typeof import("./worker-health.js").sleep;
  alive: typeof import("./worker-health.js").alive;
  pid: number;
  workerPid: typeof import("./worker-health.js").workerPid;
  one: Client;
}) {
  const { dir, sleep, alive, workerPid, one } = suiteContext;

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
    assert.equal(alive(suiteContext.pid), true, "worker kept");
    assert.equal(await workerPid(one), suiteContext.pid);
    return { waited };
  } finally {
    native.close();
  }
}
