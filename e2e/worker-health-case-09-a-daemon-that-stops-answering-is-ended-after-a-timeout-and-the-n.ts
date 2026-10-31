import assert from "node:assert/strict";
import { NativeWorker } from "../src/native.js";
export async function scenario9(suiteContext: {
  pid: number;
  alive: typeof import("./worker-health.js").alive;
  workers: typeof import("./worker-health.js").workers;
}) {
  const { alive, workers } = suiteContext;

  const native = new NativeWorker();
  try {
    assert.equal((await native.request("ping")).pid, suiteContext.pid);
    process.kill(suiteContext.pid, "SIGSTOP");
    const started = Date.now();
    const timedOut = await native.request("list_apps").then(
      () => "answered",
      (error: { code?: string }) => error.code,
    );
    assert.equal(timedOut, "worker_timeout");
    const next = await native.request("permissions");
    assert.notEqual(Number(next.pid), suiteContext.pid);
    assert.equal(alive(suiteContext.pid), false, "stopped daemon ended");
    workers.push(Number(next.pid));
    return { ms: Date.now() - started, old: suiteContext.pid, new: next.pid };
  } finally {
    native.close();
  }
}
