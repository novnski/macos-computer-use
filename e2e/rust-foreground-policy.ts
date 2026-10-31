// App-owned foreground policy E2E. MCP may read/request authorization but only the app control path
// can change mode. The owner-only policy file must survive an app-host restart.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-foreground-policy-${Date.now()}`,
);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);

type ForegroundStatus = {
  mode: "never" | "when_idle" | "always";
  idleSeconds: number;
  inputIdleSeconds: number;
  allowedNow: boolean;
  persistent: boolean;
};
type OperatorStatus = { foregroundPolicy?: ForegroundStatus };
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 5_000;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(20);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const startHost = async (readyPath: string, stopPath: string) => {
  let stderr = "";
  const child = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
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
        MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-foreground-policy-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-foreground-policy",
        MACOS_COMPUTER_USE_TASK_ID: "persistent-foreground-policy",
        MACOS_COMPUTER_USE_EPISODE_ID: "single",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "foreground host readiness",
  );
  return { child, stderr: () => stderr };
};
const makeClient = async (sessionId: string) => {
  let stderr = "";
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_ENGINE_SESSION_ID: sessionId,
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(
        privateDirectory,
        `${sessionId}-trace.jsonl`,
      ),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const client = new Client({ name: sessionId, version: "1" });
  await client.connect(transport);
  return { client, stderr: () => stderr };
};
const status = async (client: Client): Promise<ForegroundStatus> => {
  const result = await client.callTool(
    { name: "mcu_rust_operator_status", arguments: {} },
    { timeout: 30_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  const policy = (JSON.parse(text) as OperatorStatus).foregroundPolicy;
  assert.ok(policy, text);
  return policy;
};
const authorize = (client: Client) =>
  client.callTool(
    {
      name: "mcu_rust_operator_status",
      arguments: { foreground_operation: "foreground policy E2E" },
    },
    { timeout: 30_000 },
  );
const command = async (mode: ForegroundStatus["mode"], idleSeconds: number) => {
  await writeFile(
    operatorTemp,
    `${JSON.stringify({
      action: "set_foreground_policy",
      mode,
      idle_seconds: idleSeconds,
    })}\n`,
  );
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    `foreground mode ${mode}`,
  );
};

const userFront = frontmostApp();
const records: Record<string, unknown>[] = [];
let firstHost: Awaited<ReturnType<typeof startHost>> | undefined;
let secondHost: Awaited<ReturnType<typeof startHost>> | undefined;
let firstClient: Awaited<ReturnType<typeof makeClient>> | undefined;
let secondClient: Awaited<ReturnType<typeof makeClient>> | undefined;
try {
  const readyOne = resolve(privateDirectory, "ready-one");
  const stopOne = resolve(privateDirectory, "stop-one");
  firstHost = await startHost(readyOne, stopOne);
  firstClient = await makeClient("foreground-session-one");
  const initial = await status(firstClient.client);
  assert.equal(initial.mode, "never");
  assert.equal(initial.allowedNow, false);
  assert.equal(initial.persistent, true);
  const never = await authorize(firstClient.client);
  const neverText =
    never.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(never.isError, true, neverText);
  assert.match(neverText, /foreground_blocked_by_policy/);
  records.push({ initial, neverText });

  await command("when_idle", 3_600);
  const whenIdle = await eventually(
    () => status(firstClient?.client as Client),
    (value) => value.mode === "when_idle",
    "when-idle policy applied",
  );
  assert.equal(whenIdle.mode, "when_idle");
  assert.equal(whenIdle.idleSeconds, 3_600);
  assert.equal(whenIdle.allowedNow, false);
  const idleDenied = await authorize(firstClient.client);
  const idleText =
    idleDenied.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(idleDenied.isError, true, idleText);
  assert.match(idleText, /foreground_blocked_by_policy/);
  records.push({ whenIdle, idleText });

  await command("always", 30);
  const always = await eventually(
    () => status(firstClient?.client as Client),
    (value) => value.mode === "always",
    "always policy applied",
  );
  assert.equal(always.mode, "always");
  assert.equal(always.allowedNow, true);
  const allowed = await authorize(firstClient.client);
  const allowedText =
    allowed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(allowed.isError, false, allowedText);
  assert.equal((JSON.parse(allowedText) as ForegroundStatus).mode, "always");
  const policyStat = await stat(policyPath);
  assert.equal(policyStat.mode & 0o777, 0o600);
  records.push({
    always,
    persisted: JSON.parse(await readFile(policyPath, "utf8")),
  });

  await firstClient.client.close();
  await writeFile(stopOne, "stop\n");
  assert.equal(await childExit(firstHost.child), 0);
  assert.equal(existsSync(socketPath), false);

  const readyTwo = resolve(privateDirectory, "ready-two");
  const stopTwo = resolve(privateDirectory, "stop-two");
  secondHost = await startHost(readyTwo, stopTwo);
  secondClient = await makeClient("foreground-session-two");
  const restored = await status(secondClient.client);
  assert.equal(restored.mode, "always");
  assert.equal(restored.allowedNow, true);
  records.push({ restored });
  assertUserFocusKept(userFront, "foreground policy");

  await secondClient.client.close();
  await writeFile(stopTwo, "stop\n");
  assert.equal(await childExit(secondHost.child), 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await firstClient?.client.close().catch(() => {});
  await secondClient?.client.close().catch(() => {});
  for (const host of [firstHost, secondHost]) {
    if (host?.child.exitCode === null) host.child.kill("SIGTERM");
  }
}

assert.equal(firstHost?.stderr(), "");
assert.equal(secondHost?.stderr(), "");
assert.equal(firstClient?.stderr(), "");
assert.equal(secondClient?.stderr(), "");
const trace = (await readFile(appTrace, "utf8"))
  .trim()
  .split("\n")
  .map(
    (line) =>
      JSON.parse(line) as {
        event: string;
        fields?: { operation?: string; outcome?: string };
      },
  );
const authorization = trace.filter(
  (event) =>
    event.event === "span_end" &&
    event.fields?.operation === "engine.authorize_foreground",
);
assert.equal(
  authorization.filter((event) => event.fields?.outcome === "refused").length,
  2,
);
assert.equal(
  authorization.filter((event) => event.fields?.outcome === "success").length,
  1,
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      records,
      socketRemoved: !existsSync(socketPath),
      authorization,
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust foreground policy passed: ${artifact}`);
