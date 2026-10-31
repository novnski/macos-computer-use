import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import { NativeWorker } from "../src/native.js";
import type { Json } from "./worker-health.js";
export async function scenario14(suiteContext: {
  workerPid: typeof import("./worker-health.js").workerPid;
  one: Client;
  call: typeof import("./worker-health.js").call;
  responsive: string;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  two: Client;
}) {
  const { workerPid, one, call, responsive, clickIncrement, two } =
    suiteContext;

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
}
