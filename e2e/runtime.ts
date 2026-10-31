import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { phase1 } from "./runtime-phase-01.js";
import { phase2 } from "./runtime-phase-02.js";
import { phase3 } from "./runtime-phase-03.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const directory = resolve(root, `artifacts/runtime-${Date.now()}`);
await mkdir(directory, { recursive: true });
// cua calls reach the worker: the staged test worker on this run's private socket, never the
// user's own worker (the servers otherwise inherit only the SDK's default environment).
export const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;
export const client = new Client({ name: "runtime-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", env),
    stderr: "pipe",
  }),
);
export const results: unknown[] = [];
export let outcome = "failed";
try {
  const { run, png, jpeg, gif1, rejected } = await phase1({
    client,
    results,
    directory,
    root,
  });
  await phase2({ rejected, run, png, gif1, root, jpeg, env, results, client });
  await phase3({
    run,
    client,
    results,
    root,
    directory,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
  });
} finally {
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, results }, null, 2),
  );
  await client.close();
  await queryWorker(
    "shutdown_if_idle",
    env.MACOS_COMPUTER_USE_SOCKET_PATH,
  ).catch(() => {});
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
