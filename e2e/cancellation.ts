// Closing a native connection must discard queued requests and permit a fresh connection.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { NativeWorker } from "../src/native.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/cancellation-${Date.now()}`);
await mkdir(directory, { recursive: true });
const records: unknown[] = [];
let outcome = "failed";
await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "stdio";
const native = new NativeWorker();
try {
  // File waits need no Accessibility or Screen Recording and touch only this artifact folder.
  await native.request("permissions");
  const waiting = native
    .request("wait", {
      conditions: [
        {
          kind: "file",
          path: resolve(directory, "never-created"),
          state: "exists",
        },
      ],
      timeoutMs: 10000,
      observe: false,
    })
    .catch((error: Error) => ({ error: error.message }));
  // A wait runs beside the connection's other requests (docs/features/waits.md item 30).
  await sleep(200);
  const besideStarted = Date.now();
  await native.request("list_apps");
  const besideMs = Date.now() - besideStarted;
  assert.ok(besideMs < 3000, `answered during the wait after ${besideMs} ms`);
  // Requests queued behind another request are still discarded when the connection closes.
  const settle = (request: Promise<unknown>) =>
    request.then(
      (result) => ({ result }),
      (error: Error) => ({ error: error.message }),
    );
  const ahead = settle(native.request("list_apps"));
  const queued = settle(native.request("list_apps"));
  native.close();
  const result = await queued;
  const waited = await waiting;
  records.push({
    mode: "native-close",
    besideMs,
    waiting: waited,
    ahead: await ahead,
    queued: result,
  });
  assert.ok(
    "error" in result,
    "closing native transport must discard its queued request",
  );
  assert.ok(
    "error" in waited,
    "closing native transport ends the wait in flight",
  );
  assert.ok(
    (await native.request("permissions")).buildId,
    "new native requests recover",
  );
  outcome = "passed";
} finally {
  native.close();
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, records }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
