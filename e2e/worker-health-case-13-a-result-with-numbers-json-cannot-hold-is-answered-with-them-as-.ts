import assert from "node:assert/strict";
import { NativeWorker } from "../src/native.js";
export async function scenario13(_suiteContext: Record<string, never>) {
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
}
