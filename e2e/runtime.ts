import { execFileSync } from "node:child_process";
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

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("runtime E2E requires the verification VM");

export const root = resolve(import.meta.dir, "..");
export const directory = resolve(root, `artifacts/runtime-${Date.now()}`);
await mkdir(directory, { recursive: true });
// The staged test worker and sessions use this run's private socket, never the user's worker.
export let env: Record<string, string> = {};
export const client = new Client({ name: "runtime-e2e", version: "1" });
export let transport: StdioClientTransport;
export const results: unknown[] = [];
export let outcome = "failed";
let failure: string | undefined;
let stderr = "";
try {
  env = {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
    MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_ACTIVITY: "on",
    MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(directory, "private-activity"),
  } as Record<string, string>;
  // Telemetry files have one owner; avoid sharing a user-selected path among processes.
  delete env.MACOS_COMPUTER_USE_TRACE_FILE;
  // Distinct direct MCP processes must each mint their own independent session ID.
  delete env.MACOS_COMPUTER_USE_ENGINE_SESSION_ID;
  transport = new StdioClientTransport({
    ...productLaunch(root, "mcp", env),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk).slice(0, Math.max(0, 8192 - stderr.length));
  });
  await client.connect(transport);
  const { run, png, jpeg, gif1, rejected } = await phase1({
    client,
    results,
    directory,
    root,
  });
  await phase2({
    rejected,
    run,
    png,
    gif1,
    root,
    jpeg,
    env,
    results,
    client,
    transport,
    directory,
  });
  await phase3({
    run,
    client,
    results,
    root,
    directory,
    env,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
  });
} catch (error) {
  failure = String(error);
  throw error;
} finally {
  await client.close().catch((error: unknown) => {
    outcome = "failed";
    failure ??= `MCP cleanup failed: ${String(error)}`;
    process.exitCode = 1;
  });
  if (env.MACOS_COMPUTER_USE_SOCKET_PATH) {
    await queryWorker(
      "shutdown_if_idle",
      env.MACOS_COMPUTER_USE_SOCKET_PATH,
    ).catch(() => {});
  }
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, failure, results, stderr }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
