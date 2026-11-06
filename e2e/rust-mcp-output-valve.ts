// MCP stdio whose stdout the test can really stop reading.
//
// Bun 1.3.8 cannot congest a child through child.stdout.pause(): the stream reports paused but
// keeps delivering data, and the child's socketpair has a 512 KB send buffer. So the child writes
// to a FIFO that only this class reads. When the read loop stops, the kernel pipe fills (64 KB at
// most on macOS) and the server's own write returns Pending, exactly as for a stalled peer.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  read,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";

const maxBufferedBytes = 2_000_000;
const drainAfterExitMs = 1000;

function readOnce(fd: number, chunk: Buffer) {
  return new Promise<number>((done, reject) => {
    read(fd, chunk, 0, chunk.length, null, (error, count) => {
      if (!error) done(count);
      else if (error.code === "EAGAIN") done(-1);
      else reject(error);
    });
  });
}

export class ValvedStdio implements Transport {
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  onmessage?: Transport["onmessage"];
  child?: ChildProcess;
  stderr = "";
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  outputPaused = false;
  private buffer = Buffer.alloc(0);
  private stopReading = false;
  private exited?: Promise<void>;
  constructor(
    private readonly command: string,
    private readonly env: Record<string, string>,
    private readonly args: string[] = [],
  ) {}
  /** Bytes read before the valve closed and not delivered yet. */
  get heldBytes() {
    return this.outputPaused ? this.buffer.length : 0;
  }
  pauseOutput() {
    this.outputPaused = true;
  }
  resumeOutput() {
    this.outputPaused = false;
    this.deliver();
  }
  async start() {
    assert(!this.child, "transport starts once");
    // The path exists only until both ends are open, so no FIFO reaches the artifact export.
    const directory = mkdtempSync(join(tmpdir(), "mcu-output-valve-"));
    const fifo = join(directory, "stdout");
    let readFd: number;
    let writeFd: number;
    try {
      execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo]);
      readFd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      writeFd = openSync(fifo, constants.O_WRONLY);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    const child = spawn(this.command, this.args, {
      env: this.env,
      stdio: ["pipe", writeFd, "pipe"],
    });
    closeSync(writeFd);
    this.child = child;
    const reading = this.readOutput(readFd);
    this.exited = new Promise((done) => {
      child.once("exit", (code, signal) => {
        this.exit = { code, signal };
        // A descendant can inherit the write end, so end of file is not guaranteed. Drain
        // what the server wrote for a bounded time, then stop so the test process can exit.
        const stop = () => {
          this.stopReading = true;
          this.onclose?.();
          done();
        };
        if (this.outputPaused) stop();
        else
          void Promise.race([reading, Bun.sleep(drainAfterExitMs)]).then(stop);
      });
    });
    child.on("error", (error) => this.onerror?.(error));
    child.stdin?.on("error", (error) => this.onerror?.(error));
    child.stderr?.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-16000);
    });
    await new Promise<void>((done, reject) => {
      child.once("spawn", done);
      child.once("error", reject);
    });
  }
  private async readOutput(fd: number) {
    const chunk = Buffer.allocUnsafe(65_536);
    try {
      while (!this.stopReading) {
        if (this.outputPaused) {
          await Bun.sleep(5);
          continue;
        }
        const count = await readOnce(fd, chunk);
        if (count === 0) return;
        if (count < 0) {
          await Bun.sleep(2);
          continue;
        }
        this.buffer = Buffer.concat([this.buffer, chunk.subarray(0, count)]);
        if (this.buffer.length > maxBufferedBytes) {
          this.onerror?.(new Error("MCP response exceeded E2E bound"));
          return;
        }
        if (!this.outputPaused) this.deliver();
      }
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      closeSync(fd);
    }
  }
  private deliver() {
    for (;;) {
      const newline = this.buffer.indexOf(10);
      if (newline < 0) return;
      const line = this.buffer.subarray(0, newline).toString("utf8");
      this.buffer = this.buffer.subarray(newline + 1);
      try {
        this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
      } catch (error) {
        this.onerror?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
  }
  async send(message: JSONRPCMessage) {
    const input = this.child?.stdin;
    assert(input && !input.destroyed, "MCP stdin is open");
    await new Promise<void>((done, reject) => {
      input.write(`${JSON.stringify(message)}\n`, (error) =>
        error ? reject(error) : done(),
      );
    });
  }
  async waitForExit(timeoutMs = 30_000) {
    assert(this.exited, "transport was started");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("MCP child did not exit")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    assert(this.exit, "MCP child exit was observed");
    return this.exit;
  }
  async close() {
    if (!this.child) return;
    // A server blocked on output cannot finish its session cleanup behind a closed valve.
    this.resumeOutput();
    if (!this.exit) this.child.stdin?.end();
    await this.waitForExit();
  }
}
