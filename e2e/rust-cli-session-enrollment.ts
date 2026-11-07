// Real signed CLI → app-owned engine lifecycle. VM-only setup() rejects host execution.
// Failure inventory: docs/research-map/evidence/cli-session-enrollment-failure-modes.txt.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  productAppPath,
  productExecutable,
} from "../scripts/product-entrypoints.js";
import { dropCliEnrollmentReply } from "./rust-cli-session-fault.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { data, eventually, setup } from "./rust-system-lifecycle-helpers.js";

type Status = {
  pid: number;
  buildId: string;
  instanceId: string;
  activeSessions: number;
  busy: boolean;
  stopping: boolean;
};
type CliResult = {
  pid: number;
  args: string[];
  exit: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  exceededBound: boolean;
  reply?: { ok: boolean; data?: Status; error?: { code: string } };
};

const lab = await setup({ suite: "cli-enrollment" });
const socket = lab.socket;
let app = "";
let cli = "";
const home = resolve(lab.privateDirectory, "cli-home");
const records: CliResult[] = [];
const owned = new Map<ReturnType<typeof spawn>, Promise<CliResult>>();
const evidence: Record<string, unknown> = {};
let fault: Awaited<ReturnType<typeof dropCliEnrollmentReply>> | undefined;
let failure: unknown;
let cleanupFailure: unknown;

const status = async () =>
  data<Status>(await lab.call({ method: "lifecycle", action: "status" }));
function start(args: string[], endpoint = socket) {
  const child = spawn(cli, [...args, "--json", "--no-launch"], {
    cwd: lab.root,
    env: privateEngineEnvironment(lab.root, {
      ...process.env,
      HOME: home,
      MACOS_COMPUTER_USE_WORKER_APP: app,
      MACOS_COMPUTER_USE_APP_PATH: app,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: endpoint,
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: lab.settingsDomain,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let exceededBound = false;
  const timer = setTimeout(() => {
    exceededBound = true;
    child.kill("SIGKILL");
  }, 40_000);
  child.stdout.on("data", (chunk) => {
    stdout = `${stdout}${chunk}`.slice(-65_536);
  });
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-16_384);
  });
  const done = new Promise<CliResult>((yes, no) => {
    child.once("error", (error) => {
      clearTimeout(timer);
      no(error);
    });
    child.once("close", (exit, signal) => {
      clearTimeout(timer);
      owned.delete(child);
      const record: CliResult = {
        pid: child.pid ?? 0,
        args,
        exit,
        signal,
        stdout,
        stderr,
        exceededBound,
      };
      try {
        if (stdout.trim()) record.reply = JSON.parse(stdout);
      } catch {}
      records.push(record);
      yes(record);
    });
  });
  owned.set(child, done);
  void done.catch(() => {});
  return { child, done };
}
async function idle(label: string) {
  return eventually(
    status,
    (value) => value.activeSessions === 0 && !value.busy && !value.stopping,
    label,
  );
}

try {
  app = productAppPath(lab.root);
  cli = productExecutable(lab.root, "mcu");
  await mkdir(home, { mode: 0o700 });
  const initial = await idle("initial app has no CLI enrollment");
  const file = resolve(lab.privateDirectory, "release-wait");
  const waiting = start(["wait", "--file", file, "--timeout", "20000"]);
  const live = await eventually(
    status,
    (value) => value.activeSessions === 1 && value.busy,
    "real CLI has one canonical session",
  );
  assert.equal(live.pid, initial.pid);
  const passive = await start(["status"]).done;
  assert.equal(passive.exit, 0, passive.stderr);
  assert.equal(
    passive.reply?.data?.activeSessions,
    1,
    "status must not register a second owner",
  );
  const refused = await start([
    "stop",
    "--expected-instance",
    initial.instanceId,
  ]).done;
  assert.notEqual(
    refused.exit,
    0,
    "idle shutdown refuses the enrolled CLI owner",
  );
  assert.equal(refused.reply?.error?.code, "worker_busy");
  assert.equal((await status()).stopping, false);
  await writeFile(file, "actual file condition\n");
  const completed = await waiting.done;
  assert.equal(completed.exit, 0, completed.stderr);
  assert.equal(completed.reply?.ok, true);
  const afterDrop = await idle(
    "CLI Drop acknowledged closing and real engine settled",
  );
  assert.equal(afterDrop.instanceId, initial.instanceId);
  evidence.normal = { initial, live, passive, refused, completed, afterDrop };

  const crashed = start([
    "wait",
    "--file",
    `${file}-never`,
    "--timeout",
    "20000",
  ]);
  const beforeExit = await eventually(
    status,
    (value) => value.activeSessions === 1,
    "second CLI enrolled before abrupt exit",
  );
  assert(crashed.child.pid && crashed.child.pid !== initial.pid);
  crashed.child.kill("SIGKILL");
  const killed = await crashed.done;
  assert.equal(killed.signal, "SIGKILL");
  const afterExit = await idle(
    "kernel peer exit closes canonical CLI ownership without Drop",
  );
  assert.equal(afterExit.instanceId, initial.instanceId);
  evidence.abruptExit = { beforeExit, killed, afterExit };

  const faultSocket = resolve(lab.privateDirectory, "ack.sock");
  fault = await dropCliEnrollmentReply(faultSocket, socket);
  // The CLI refuses a private endpoint that is not an owned 0600 socket.
  await chmod(faultSocket, 0o600);
  const rejected = await start(["apps"], faultSocket).done;
  assert.notEqual(
    rejected.exit,
    0,
    "lost enrollment acknowledgement refuses tool work",
  );
  assert.equal(rejected.reply?.ok, false);
  assert.equal(fault.receipt.droppedReplies, 1);
  const registration = fault.receipt.methods.filter(
    (row) => row.method === "session_connected",
  );
  const disconnect = fault.receipt.methods.filter(
    (row) => row.method === "session_disconnected",
  );
  assert.equal(registration.length, 1);
  assert.equal(
    disconnect.length,
    1,
    "failed enrollment rolls back once with a fresh control",
  );
  assert.equal(disconnect[0].session, registration[0].session);
  assert(
    fault.receipt.methods.every((row) =>
      ["lifecycle", "session_connected", "session_disconnected"].includes(
        row.method,
      ),
    ),
    "missing acknowledgement dispatched no tool request",
  );
  const afterRollback = await idle(
    "lost-ack rollback closed the real engine enrollment",
  );
  evidence.lostAcknowledgement = {
    rejected,
    receipt: fault.receipt,
    afterRollback,
  };
} catch (error) {
  failure = error;
} finally {
  const unfinished = [...owned];
  for (const [child] of unfinished) child.kill("SIGKILL");
  const childCleanup = await Promise.allSettled(
    unfinished.map(([, done]) => done),
  );
  for (const result of childCleanup)
    if (result.status === "rejected") cleanupFailure = result.reason;
  try {
    await fault?.close();
  } catch (error) {
    cleanupFailure = error;
  }
  try {
    await lab.close();
  } catch (error) {
    cleanupFailure = error;
  }
  await writeFile(
    resolve(lab.artifact, "cli-session-enrollment-evidence.json"),
    JSON.stringify(
      {
        ok: !failure && !cleanupFailure,
        evidence,
        records,
        transport: "signed native CLI and real app-owned engine",
        engineMode: "guarded engine-host fixture",
        normalAppPresentationAcceptance: "separate operator UI gate",
        error: failure ? String(failure) : null,
        cleanupError: cleanupFailure ? String(cleanupFailure) : null,
        additionalRequiredCoverage: [
          "native launch-placement cleanup",
          "canonical closing lease retains actual async work",
        ],
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupFailure) throw cleanupFailure;
console.log(
  `PASS CLI canonical enrollment; artifact ${lab.artifact}/cli-session-enrollment-evidence.json`,
);
