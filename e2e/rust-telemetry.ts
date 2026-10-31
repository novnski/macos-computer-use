// VM-only subprocess E2E. Failure contract: docs/features/rust-telemetry.md.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { appBinary } from "./rust-environment.js";
import {
  telemetryTerminalBackpressure,
  unreadStderr,
} from "./rust-telemetry-backpressure.js";
import { telemetryCorrelation } from "./rust-telemetry-correlation.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
  "rust telemetry requires an actual E2E VM",
);

const run = promisify(execFile);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-telemetry-${Date.now()}`);
const directory = resolve(artifact, "private");
const binary = resolve(root, "build/rust-telemetry-probe");
await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
const sentinel = "private payload: password=https://example.invalid/token";
const baseEnv = {
  ...process.env,
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
  MACOS_COMPUTER_USE_RUN_ID: "rust-telemetry-e2e",
  MACOS_COMPUTER_USE_SUITE: "rust-telemetry",
  MACOS_COMPUTER_USE_TASK_ID: "failure-contract",
  MACOS_COMPUTER_USE_EPISODE_ID: "single",
  MCU_E2E_PRIVATE_PANIC: sentinel,
} as Record<string, string>;
const env = (file: string) => ({
  ...baseEnv,
  MACOS_COMPUTER_USE_TRACE_FILE: file,
});
type TraceEvent = {
  schemaVersion: number;
  processInstanceId?: string;
  event: string;
  reason?: string;
  runId?: string;
  taskId?: string;
  fields?: { outcome?: string };
  stats: Record<string, number>;
};
const events = async (file: string): Promise<TraceEvent[]> =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const probe = async (mode: string, file: string) => {
  const output = await run(binary, [mode], {
    cwd: root,
    env: env(file),
    timeout: 20_000,
  });
  assert.equal(output.stderr, "");
  return JSON.parse(output.stdout) as {
    file: string;
    flushed: boolean;
    stats: Record<string, number>;
    emitP95Micros: number;
    emittedEvents: number;
  };
};
const terminal = (file: string) => events(`${file}.terminal.jsonl`);

const normalFile = resolve(directory, "normal.jsonl");
const normal = await probe("normal", normalFile);
assert.equal(normal.flushed, true);
const normalEvents = await events(normalFile);
assert.ok(normalEvents.some((event) => event.fields?.outcome === "abandoned"));
assert.ok(
  normalEvents.every(
    (event) =>
      event.schemaVersion === 2 &&
      event.processInstanceId &&
      event.runId === "rust-telemetry-e2e" &&
      event.taskId === "failure-contract",
  ),
);
const normalTerminal = await terminal(normalFile);
assert.equal(normalTerminal.length, 1);
assert.equal(normalTerminal[0]?.reason, "clean");

// Restart must preserve complete records and discard a crash's unterminated suffix, including
// in the separately preopened terminal log. A large suffix must fail without an unbounded read.
const recoveryFile = resolve(directory, "recovery.jsonl");
const completed = `${JSON.stringify({ schemaVersion: 2, event: "before_crash" })}\n`;
const fragment = `{"schemaVersion":2,"event":"${sentinel}`;
for (const file of [recoveryFile, `${recoveryFile}.terminal.jsonl`])
  await writeFile(file, completed + fragment, { mode: 0o600 });
assert.equal((await probe("normal", recoveryFile)).flushed, true);
const recoveredEvents = await events(recoveryFile);
const recoveredTerminal = await terminal(recoveryFile);
assert.equal(recoveredEvents[0]?.event, "before_crash");
assert.ok(recoveredEvents.some((event) => event.event === "process_start"));
assert.equal(recoveredTerminal.length, 2);
assert.equal(recoveredTerminal[0]?.event, "before_crash");
assert.equal(recoveredTerminal[1]?.reason, "clean");
for (const file of [recoveryFile, `${recoveryFile}.terminal.jsonl`])
  assert.equal((await readFile(file, "utf8")).includes(sentinel), false);
const uncommittedFile = resolve(directory, "uncommitted.jsonl");
await writeFile(uncommittedFile, fragment, { mode: 0o600 });
await probe("normal", uncommittedFile);
assert.equal((await events(uncommittedFile))[0]?.event, "process_start");
const longSuffixFile = resolve(directory, "long-suffix.jsonl");
const longSuffix = Buffer.alloc(16 * 1024 + 1, "x");
await writeFile(longSuffixFile, longSuffix, { mode: 0o600 });
await assert.rejects(
  run(binary, ["normal"], { env: env(longSuffixFile), timeout: 5_000 }),
);
assert.deepEqual(await readFile(longSuffixFile), longSuffix);

// Leave stderr unread for the entire lifetime. Even after shutdown times out, terminal output
// must not wait on the writer's stderr lock. A child-process "pipe" is insufficient because the
// JS runtime may drain it internally without a listener. An owner-only FIFO opened read/write by
// this parent has a reader, never gets consumed, and deterministically fills. A pre-fix process
// needs SIGKILL at the deadline; open/inheritance/cleanup failures also fail this VM E2E.
const terminalBackpressure = await telemetryTerminalBackpressure({
  binary,
  directory,
  env,
  sentinel,
});

const rotatedFile = resolve(directory, "rotate.jsonl");
const rotation = await probe("rotate", rotatedFile);
assert.equal(rotation.flushed, true);
assert.ok((await stat(`${rotatedFile}.2`)).size > 0);
assert.equal(await stat(`${rotatedFile}.3`).catch(() => undefined), undefined);
for (const file of [rotatedFile, `${rotatedFile}.1`, `${rotatedFile}.2`]) {
  const metadata = await stat(file);
  assert.ok(metadata.size <= 4096);
  assert.equal(metadata.mode & 0o777, 0o600);
  await events(file); // Every retained record is complete JSON.
}

const burstFile = resolve(directory, "burst.jsonl");
const burst = await probe("burst", burstFile);
assert.equal(burst.flushed, true);
assert.ok(burst.stats.droppedEvents > 0);
assert.ok(burst.stats.queueHighWater <= burst.stats.queueCapacity);
assert.ok(
  burst.emitP95Micros < 250,
  `emit p95 ${burst.emitP95Micros} us exceeded 250 us`,
);
assert.equal(burst.stats.droppedEvents + burst.stats.writtenEvents, 80_001);
const burstTerminal = (await terminal(burstFile))[0];
assert.equal(burstTerminal?.stats.droppedEvents, burst.stats.droppedEvents);
assert.equal(burstTerminal?.stats.pendingDrops, burst.stats.pendingDrops);

// Shutdown must close producer admission before its queue marker. Otherwise producers can
// enqueue behind that marker and their accepted events disappear when the receiver exits.
const shutdownRaces = [];
for (let index = 0; index < 8; index++) {
  const race = await probe(
    "shutdown-race",
    resolve(directory, `shutdown-race-${index}.jsonl`),
  );
  assert.equal(race.flushed, true);
  assert.equal(
    race.stats.droppedEvents + race.stats.writtenEvents,
    race.emittedEvents,
    "every concurrently emitted event is written or counted as dropped",
  );
  shutdownRaces.push({
    stats: race.stats,
    emittedEvents: race.emittedEvents,
    flushed: race.flushed,
  });
}

const panicFile = resolve(directory, "panic.jsonl");
await assert.rejects(
  run(binary, ["panic"], { env: env(panicFile), timeout: 20_000 }),
);
const panicTerminal = await terminal(panicFile);
assert.equal(panicTerminal.length, 1);
assert.equal(panicTerminal[0]?.event, "process_panic");
assert.ok(panicTerminal[0]?.stats.droppedEvents > 0);
assert.equal(
  (await readFile(`${panicFile}.terminal.jsonl`, "utf8")).includes(sentinel),
  false,
);

for (const [mode, reason] of [
  ["exit", "unknown"],
  ["error", "error"],
]) {
  const file = resolve(directory, `${mode}.jsonl`);
  await assert.rejects(
    run(binary, [String(mode)], { env: env(file), timeout: 5_000 }),
  );
  const records = await terminal(file);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.event, "process_exit");
  assert.equal(records[0]?.reason, reason);
}
const invalidLabelFile = resolve(directory, "invalid-label.jsonl");
await run(binary, ["normal"], {
  env: { ...env(invalidLabelFile), MACOS_COMPUTER_USE_RUN_ID: sentinel },
});
assert.ok(
  (await events(invalidLabelFile)).every((event) => event.runId === undefined),
);

const hold = async (file: string, mode = "hold") => {
  const blockedStderr = ["shutdown-pending", "owner-lifetime"].includes(mode)
    ? unreadStderr(`${file}.stderr.pipe`)
    : undefined;
  const child = spawn(binary, [mode], {
    env: env(file),
    stdio: ["pipe", "pipe", blockedStderr?.fd ?? "pipe"],
  });
  blockedStderr?.inherited();
  const childStdin = child.stdin;
  const childStdout = child.stdout;
  assert.ok(childStdin, `${mode} stdin pipe was not created`);
  assert.ok(childStdout, `${mode} stdout pipe was not created`);
  const outputEnded = new Promise<void>((done) =>
    childStdout.once("end", done),
  );
  let source = "";
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => {
        child.kill();
        rejectReady(new Error("holder did not become ready"));
      }, 5_000);
      child.once("exit", (code) => {
        clearTimeout(timeout);
        rejectReady(new Error(`holder exited ${code}`));
      });
      child.once("error", rejectReady);
      childStdout.on("data", (chunk) => {
        source += String(chunk);
        if (source.includes("\n")) {
          clearTimeout(timeout);
          resolveReady();
        }
      });
    });
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await blockedStderr?.close();
    throw error;
  }
  const ready = JSON.parse(source.trim()) as { file: string };
  return {
    child,
    file: ready.file,
    releaseStderr() {
      if (blockedStderr) blockedStderr.drain();
      else child.stderr?.resume();
    },
    output: async () => {
      await outputEnded;
      return source;
    },
    stop: async () => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const ended = new Promise<void>((done) =>
            child.once("exit", () => done()),
          );
          childStdin.end("stop\n");
          try {
            await Promise.race([
              ended,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  child.kill("SIGKILL");
                  reject(new Error("holder did not stop"));
                }, 5_000);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
      } finally {
        await blockedStderr?.close();
      }
    },
  };
};
// Keep the writer blocked while Shutdown is already queued, then emit behind it. This gives
// a deterministic accounting check in addition to the concurrent-producer stress above.
const pendingShutdown = await hold(
  resolve(directory, "pending-shutdown.jsonl"),
  "shutdown-pending",
);
let pendingShutdownResult: {
  emittedEvents: number;
  stats: Record<string, number>;
};
try {
  pendingShutdown.releaseStderr();
  await pendingShutdown.stop();
  pendingShutdownResult = JSON.parse(
    (await pendingShutdown.output()).trim().split("\n").at(-1) ?? "{}",
  );
  assert.equal(
    pendingShutdownResult.stats.droppedEvents +
      pendingShutdownResult.stats.writtenEvents,
    pendingShutdownResult.emittedEvents,
  );
} finally {
  pendingShutdown.releaseStderr();
  await pendingShutdown.stop();
}
const drainingFile = resolve(directory, "draining-owner.jsonl");
const drainingOwner = await hold(drainingFile, "owner-lifetime");
try {
  assert.notEqual(
    drainingOwner.file,
    drainingFile,
    "dropping a handle cannot release a writer's ownership while it is draining",
  );
} finally {
  await drainingOwner.stop();
}
const sharedFile = resolve(directory, "shared.jsonl");
const owner = await hold(sharedFile);
try {
  const concurrent = await probe("normal", sharedFile);
  assert.notEqual(concurrent.file, owner.file);
  assert.deepEqual(
    (await events(sharedFile)).map((event) => event.event),
    ["process_start", "holder_ready"],
  );
} finally {
  await owner.stop();
}

// A different live writer explicitly owns the proposed rotation destination.
const protectedFile = resolve(directory, "protected.jsonl");
const victim = await hold(`${protectedFile}.1`);
try {
  const before = await readFile(victim.file);
  const output = await run(binary, ["rotate"], {
    env: env(protectedFile),
    timeout: 20_000,
  });
  const failed = JSON.parse(output.stdout);
  assert.equal(failed.flushed, false);
  assert.ok(failed.stats.writerErrors > 0);
  assert.deepEqual(await readFile(victim.file), before);
  assert.ok((await stat(protectedFile)).size <= 4096);
} finally {
  await victim.stop();
}

for (const suffix of [
  "",
  ".owner",
  ".terminal.jsonl",
  ".terminal.jsonl.owner",
]) {
  const target = resolve(directory, `unsafe-${suffix.length}.jsonl`);
  const untouched = resolve(directory, `untouched-${suffix.length}`);
  await writeFile(untouched, sentinel, { mode: 0o600 });
  await symlink(untouched, `${target}${suffix}`);
  await assert.rejects(
    run(binary, ["normal"], { env: env(target), timeout: 5_000 }),
  );
  assert.equal(await readFile(untouched, "utf8"), sentinel);
}
const broadFile = resolve(directory, "broad.jsonl");
await writeFile(broadFile, sentinel, { mode: 0o644 });
await chmod(broadFile, 0o644);
await assert.rejects(
  run(binary, ["normal"], { env: env(broadFile), timeout: 5_000 }),
);
assert.equal(await readFile(broadFile, "utf8"), sentinel);
const hardlinkFile = resolve(directory, "hardlink.jsonl");
await link(normalFile, hardlinkFile);
await assert.rejects(
  run(binary, ["normal"], { env: env(hardlinkFile), timeout: 5_000 }),
);
// Remove only the fixture-created link so the original trace can be summarized below.
await unlink(hardlinkFile);
const fifoFile = resolve(directory, "fifo.jsonl");
await run("mkfifo", [fifoFile]);
await assert.rejects(
  run(binary, ["normal"], { env: env(fifoFile), timeout: 5_000 }),
);

const malformed = resolve(directory, "malformed.jsonl");
await writeFile(
  malformed,
  `not json\n${JSON.stringify({ schemaVersion: 2, level: "error", event: sentinel, fields: { text: sentinel } })}\n${"x".repeat(20_000)}\n`,
  { mode: 0o600 },
);
const legacy = resolve(directory, "legacy.jsonl");
await writeFile(
  legacy,
  `${JSON.stringify({ schemaVersion: 1, event: "span_end", droppedBefore: 7, fields: { outcome: "abandoned", text: sentinel } })}\n${JSON.stringify({ schemaVersion: 1, event: "span_end", droppedBefore: 5, fields: { outcome: "success" } })}\n`,
  { mode: 0o600 },
);
const oversized = resolve(directory, "oversized.jsonl");
await writeFile(oversized, Buffer.alloc(4 * 1024 * 1024 + 1, "x"), {
  mode: 0o600,
});
// A final JSON object is uncommitted until its newline arrives. Neither a torn write nor
// the scan budget landing exactly after `}` may manufacture a clean exit in diagnostics.
const committedExit = JSON.stringify({
  schemaVersion: 2,
  event: "process_exit",
  reason: "clean",
});
const tornDiagnostics = resolve(directory, "diagnostic-torn.jsonl");
await writeFile(tornDiagnostics, `${committedExit}\n${committedExit}`, {
  mode: 0o600,
});
const partialDiagnostics = resolve(directory, "diagnostic-partial.jsonl");
await writeFile(partialDiagnostics, `${committedExit}\n{"schemaVersion":`, {
  mode: 0o600,
});
const cutoffDiagnostics = resolve(directory, "diagnostic-cutoff.jsonl");
await writeFile(
  cutoffDiagnostics,
  `${" ".repeat(4 * 1024 * 1024 - committedExit.length - 1)}\n${committedExit}\n`,
  { mode: 0o600 },
);
const diagnosticPaths = [
  normalFile,
  `${normalFile}.terminal.jsonl`,
  `${panicFile}.terminal.jsonl`,
  malformed,
  broadFile,
  legacy,
  oversized,
  fifoFile,
  tornDiagnostics,
  partialDiagnostics,
  cutoffDiagnostics,
];
const diagnostics = JSON.parse(
  (await run(binary, ["diagnostics", ...diagnosticPaths])).stdout,
);
assert.equal(diagnostics.schemaVersion, 1);
assert.equal(diagnostics.telemetrySchemaVersion, 2);
assert.equal(diagnostics.files[2].panics, 1);
assert.equal(diagnostics.files[3].malformedRecords, 2);
assert.equal(diagnostics.files[3].errorRecords, 1);
assert.equal(diagnostics.files[4].readable, false);
assert.equal(diagnostics.files[5].abandonedSpans, 1);
assert.equal(diagnostics.files[5].maxDroppedEvents, 12);
assert.equal(diagnostics.files[6].truncated, true);
assert.equal(diagnostics.files[6].bytesScanned, 4 * 1024 * 1024);
assert.equal(diagnostics.files[7].readable, false);
for (const index of [8, 9]) {
  assert.equal(diagnostics.files[index].readable, true);
  assert.equal(diagnostics.files[index].truncated, true);
  assert.equal(diagnostics.files[index].records, 1);
  assert.equal(diagnostics.files[index].cleanExits, 1);
  assert.equal(diagnostics.files[index].malformedRecords, 0);
}
assert.equal(diagnostics.files[10].readable, true);
assert.equal(diagnostics.files[10].truncated, true);
assert.equal(diagnostics.files[10].bytesScanned, 4 * 1024 * 1024);
assert.equal(diagnostics.files[10].records, 0);
assert.equal(diagnostics.files[10].cleanExits, 0);
assert.equal(diagnostics.files[10].malformedRecords, 1);
const boundedDiagnostics = JSON.parse(
  (await run(binary, ["diagnostics", ...Array<string>(67).fill(legacy)]))
    .stdout,
);
assert.equal(boundedDiagnostics.files.length, 64);
assert.equal(boundedDiagnostics.omittedFiles, 3);
assert.equal(JSON.stringify(diagnostics).includes(sentinel), false);
assert.equal(JSON.stringify(diagnostics).includes(directory), false);
await writeFile(
  resolve(artifact, "diagnostics.json"),
  `${JSON.stringify(diagnostics, null, 2)}\n`,
);
const correlation = await telemetryCorrelation(root, artifact, baseEnv);
const hashes: Record<string, string> = {};
for (const file of [
  binary,
  appBinary(root),
  ...["mcu-server", "mcu-gateway"].map((name) => resolve(root, "dist", name)),
])
  hashes[file.slice(file.lastIndexOf("/") + 1)] = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      schemaVersion: 2,
      hashes,
      burst: burst.stats,
      shutdownRaces,
      crashRecovery: {
        completeEvents: recoveredEvents.length,
        terminalRecords: recoveredTerminal.length,
        refusedSuffixBytes: longSuffix.length,
      },
      terminalBackpressure,
      pendingShutdown: pendingShutdownResult,
      drainingOwnerFile: drainingOwner.file.slice(directory.length + 1),
      emitP95Micros: burst.emitP95Micros,
      correlation,
      diagnosticPathIndexes: diagnosticPaths.map((path) =>
        path.slice(directory.length + 1),
      ),
      privateFiles: await readdir(directory),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust telemetry passed: ${artifact}`);
