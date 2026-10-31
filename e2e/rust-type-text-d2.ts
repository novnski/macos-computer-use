// RM-040D2 native and Chromium typed-text E2E. Run only via scripts/vm-e2e.ts in a test VM.
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { runChromiumTypeTextD2 } from "./rust-type-text-d2-chromium.js";
import { stopChild } from "./rust-type-text-d2-cleanup.js";
import {
  eventually,
  requireTrue,
  resultText,
  submittedTextForPrivacy,
} from "./rust-type-text-d2-core.js";
import { runNativeTypeTextD2 } from "./rust-type-text-d2-native.js";
import { assertNoTextLeaks } from "./rust-type-text-d2-privacy.js";
import { assertTypeTextTrace } from "./rust-type-text-trace.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error(
    "rust-type-text-d2 runs only in a verified VM via scripts/vm-e2e.ts",
  );

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-type-text-d2-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "server-trace.jsonl");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator.json");
const operatorTemp = `${operatorPath}.tmp`;
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
await writeFile(
  policyPath,
  `${JSON.stringify({ mode: "never", idleSeconds: 30 })}\n`,
  { mode: 0o600 },
);

const userFront = frontmostApp();
const client = new Client({ name: "rust-type-text-d2-e2e", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "rust-type-text-d2",
    MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_RUN_ID: "rust-type-text-d2-e2e",
    MACOS_COMPUTER_USE_SUITE: "rust-type-text-d2",
    MACOS_COMPUTER_USE_TASK_ID: "native-and-chromium-type",
    MACOS_COMPUTER_USE_EPISODE_ID: "single",
  }),
  stderr: "pipe",
});
let host: ChildProcessWithoutNullStreams | undefined;
let serverStderr = "";
let hostStderr = "";
let currentScenario = "setup";
const completed: string[] = [];
const check = async (name: string, body: () => Promise<void>) => {
  currentScenario = name;
  await body();
  completed.push(name);
};
const operatorCommand = async (value: Record<string, unknown>) => {
  await writeFile(operatorTemp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (present) => !present,
    "operator command not consumed",
  );
};
const operatorStatus = async () => {
  const reply = await client.callTool(
    { name: "mcu_rust_operator_status", arguments: {} },
    { timeout: 30_000 },
  );
  requireTrue(reply.isError !== true, "Rust operator status failed");
  try {
    return JSON.parse(resultText(reply)) as Record<string, unknown>;
  } catch {
    throw new Error("Rust operator status was not JSON");
  }
};
const verdictPath = resolve(artifact, "result.json");
try {
  host = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  host.stderr.on("data", (chunk) => {
    hostStderr += String(chunk);
  });
  transport.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "Rust type-text host readiness",
  );
  await client.connect(transport);
  requireTrue(
    userFront.pid > 0 && userFront.bundleId.length > 0,
    "no user frontmost app",
  );
  const context = {
    root,
    artifact,
    privateDirectory,
    client,
    userFront,
    check,
    operatorCommand,
    operatorStatus,
  };
  const native = await runNativeTypeTextD2(context);
  const chromium = await runChromiumTypeTextD2(context);
  assertUserFocusKept(userFront, "Rust D2 typed text");
  await client.callTool(
    { name: "mcu_rust_turn_ended", arguments: {} },
    { timeout: 30_000 },
  );
  await client.close();
  requireTrue(host, "Rust D2 host was not started");
  const exit =
    host.exitCode !== null
      ? Promise.resolve(host.exitCode)
      : new Promise<number | null>((resolveExit) =>
          host?.once("exit", (code) => resolveExit(code)),
        );
  await writeFile(stopPath, "stop\n", { mode: 0o600 });
  requireTrue(
    (await Promise.race([
      exit,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("host did not exit")), 5_000),
      ),
    ])) === 0,
    "Rust D2 host did not stop cleanly",
  );
  const trace = await readFile(traceFile, "utf8");
  const traceEvents = assertTypeTextTrace(trace);
  const submitted = submittedTextForPrivacy();
  requireTrue(
    native.public.evidenceRows === native.public.cases &&
      chromium.public.evidenceRows === chromium.public.cases,
    "private per-case evidence count mismatch",
  );
  requireTrue(
    serverStderr.length === 0 && hostStderr.length === 0,
    "Rust D2 stderr was not quiet",
  );
  const verdict = {
    suite: "rust-type-text-d2",
    outcome: "passed",
    scenarioCount: completed.length,
    submittedCount: submitted.length,
    native: native.public,
    chromium: chromium.public,
    digests: {
      traceSha256: sha256(trace),
      nativeSha256: native.privateSha256,
      chromiumSha256: chromium.privateSha256,
    },
    traceEvents,
  };
  const publicText = `${JSON.stringify(verdict, null, 2)}\n`;
  assertNoTextLeaks(trace, serverStderr, hostStderr, publicText, submitted, [
    ...native.privateText,
    ...chromium.privateText,
  ]);
  await writeFile(verdictPath, publicText);
  console.log(`rust type text D2 passed: ${artifact}`);
} catch (error) {
  await writeFile(
    resolve(privateDirectory, "failure.txt"),
    `${currentScenario}\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    { mode: 0o600 },
  );
  await writeFile(
    verdictPath,
    `${JSON.stringify({ suite: "rust-type-text-d2", outcome: "failed", completedCount: completed.length }, null, 2)}\n`,
  );
  throw new Error(
    `rust type text D2 failed: ${currentScenario}; private evidence: ${artifact}`,
  );
} finally {
  await client.close().catch(() => {});
  try {
    await stopChild(host, "Rust D2 engine host");
  } finally {
    if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
  }
}
