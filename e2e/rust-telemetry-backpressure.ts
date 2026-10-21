import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, createReadStream, openSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";

function requireVm() {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "run through vm-e2e",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
    "telemetry backpressure requires an actual E2E VM",
  );
}

export const unreadStderr = (path: string) => {
  requireVm();
  execFileSync("/usr/bin/mkfifo", ["-m", "600", path]);
  // The temporary read/write keeper lets both real ends open without blocking. The retained
  // read descriptor itself is blocking, so a stream can later drain that exact fd without a
  // second pathname open that could hang after the child writer has already exited.
  const keeperFd = openSync(path, constants.O_RDWR);
  const readFd = openSync(path, constants.O_RDONLY);
  const writeFd = openSync(path, constants.O_WRONLY);
  closeSync(keeperFd);
  let reader: ReturnType<typeof createReadStream> | undefined;
  let readerError: Error | undefined;
  let parentWriterOpen = true;
  let closed = false;
  return {
    fd: writeFd,
    inherited() {
      if (parentWriterOpen) closeSync(writeFd);
      parentWriterOpen = false;
    },
    drain() {
      if (!reader) {
        reader = createReadStream("", { fd: readFd, autoClose: true });
        reader.once("error", (error) => {
          readerError = error;
        });
        reader.resume();
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (parentWriterOpen) closeSync(writeFd);
      parentWriterOpen = false;
      if (reader) {
        await new Promise<void>((done) => {
          if (reader?.closed) return done();
          reader?.once("close", done);
          reader?.destroy();
        });
      } else {
        closeSync(readFd);
      }
      await unlink(path);
      if (readerError) throw readerError;
    },
  };
};

export async function telemetryTerminalBackpressure({
  binary,
  directory,
  env,
  sentinel,
}: {
  binary: string;
  directory: string;
  env: (file: string) => Record<string, string>;
  sentinel: string;
}) {
  const results = [];
  for (const mode of ["terminal-backpressure", "panic-backpressure"]) {
    const file = resolve(directory, `${mode}.jsonl`);
    const blockedStderr = unreadStderr(
      resolve(directory, `${mode}-stderr.pipe`),
    );
    const started = Date.now();
    const child = spawn(binary, [mode], {
      env: env(file),
      stdio: ["ignore", "pipe", blockedStderr.fd],
    });
    blockedStderr.inherited();
    const childStdout = child.stdout;
    assert.ok(childStdout, `${mode} stdout pipe was not created`);
    let output = "";
    const outputEnded = new Promise<void>((done) =>
      childStdout.once("end", done),
    );
    childStdout.on("data", (chunk) => {
      output += String(chunk);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let exit: { code: number | null; signal: string | null };
    try {
      exit = await new Promise((done, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => done({ code, signal }));
        timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`${mode} blocked on unread stderr`));
        }, 5_000);
      });
      await outputEnded;
    } finally {
      clearTimeout(timer);
      childStdout.destroy();
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await blockedStderr.close();
    }
    assert.notEqual(output, "", `${mode} exited before its readiness receipt`);
    assert.equal(JSON.parse(output).ready, true);
    if (mode === "terminal-backpressure") assert.equal(exit.code, 0);
    else assert.notEqual(exit.code, 0);
    const terminalFile = `${file}.terminal.jsonl`;
    const source = await readFile(terminalFile, "utf8");
    const records = source
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { reason?: string });
    assert.equal(records.length, 1);
    assert.equal(
      records[0]?.reason,
      mode === "terminal-backpressure" ? "clean" : "panic",
    );
    assert.equal(source.includes(sentinel), false);
    results.push({ mode, ...exit, elapsedMs: Date.now() - started });
  }
  const cleanupStderr = unreadStderr(
    resolve(directory, "exited-before-drain-stderr.pipe"),
  );
  const cleanupChild = spawn("/usr/bin/true", [], {
    stdio: ["ignore", "ignore", cleanupStderr.fd],
  });
  cleanupStderr.inherited();
  const cleanupStarted = Date.now();
  const cleanupExit = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((resolveExit, rejectExit) => {
    cleanupChild.once("error", rejectExit);
    cleanupChild.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  cleanupStderr.drain();
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cleanupStderr.close(),
      new Promise<never>((_, reject) => {
        cleanupTimer = setTimeout(
          () => reject(new Error("exited-before-drain FIFO cleanup blocked")),
          1_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(cleanupTimer);
  }
  assert.equal(cleanupExit.code, 0);
  results.push({
    mode: "exited-before-drain",
    ...cleanupExit,
    elapsedMs: Date.now() - cleanupStarted,
  });
  return results;
}
