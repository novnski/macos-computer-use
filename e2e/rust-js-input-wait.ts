import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import { eventually } from "./rust-action-settle-helpers.js";
import { resultText } from "./rust-js-connection.js";

export async function holdInput() {
  const child = spawn(
    "/usr/bin/python3",
    [
      "-u",
      "-c",
      [
        "import os,fcntl,sys,signal",
        "signal.alarm(15)",
        "p=f'/private/tmp/macos-computer-use-rust-action-{os.getuid()}.lock'",
        "fd=os.open(p,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)",
        "fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)",
        "print('ready',flush=True)",
        "sys.stdin.readline()",
        "os.close(fd)",
      ].join(";"),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    await eventually(
      async () => output,
      (value) => value.includes("ready"),
      "external input lock held",
    );
  } catch (error) {
    child.kill();
    throw error;
  }
  return async () => {
    child.stdin.end();
    await eventually(
      async () => child.exitCode !== null || child.signalCode !== null,
      Boolean,
      "input lock released",
    );
    assert.equal(child.exitCode, 0, output);
  };
}

export async function verifyJsInputWait(input: {
  client: Client;
  trace: string;
  observe: () => Promise<void>;
  count: () => Promise<number>;
  scenarios: Record<string, unknown>[];
}) {
  const { client, trace, observe, count, scenarios } = input;
  const events = async () =>
    (await readFile(trace, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const starts = async () =>
    (await events()).filter(
      (event) =>
        event.event === "span_start" &&
        event.fields?.operation === "engine.press",
    ).length;
  const call = (code: string, timeout_ms = 10000, signal?: AbortSignal) =>
    client.callTool(
      { name: "mcu_rust_js", arguments: { code, timeout_ms } },
      { signal, timeout: 15000 },
    );
  for (const mode of ["immediate", "wait", "cancel", "deadline"] as const) {
    await observe();
    const before = await count();
    const initialStarts = await starts();
    const release = await holdInput();
    let released = false;
    try {
      const controller = new AbortController();
      const began = Date.now();
      const work = call(
        `await app.press(ref,{waitForInputMs:${mode === "immediate" ? 0 : 5000}})`,
        mode === "deadline" ? 200 : 10000,
        controller.signal,
      ).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error: String(error) }),
      );
      await eventually(
        starts,
        (value) => value > initialStarts,
        "native press reached the shared engine",
      );
      assert.equal(
        await count(),
        before,
        "input was sent while the lock was held",
      );
      if (mode === "wait") {
        await Bun.sleep(80);
        await release();
        released = true;
      } else if (mode === "cancel") controller.abort();
      const settled = await work;
      const text = settled.result
        ? resultText(settled.result)
        : (settled.error ?? "missing reply");
      if (mode === "wait") {
        assert(settled.result && !settled.result.isError, text);
        await eventually(
          count,
          (value) => value === before + 1,
          "queued press delivered exactly once",
        );
      } else {
        assert(
          settled.error || settled.result?.isError,
          "contended/cancelled input reported success",
        );
        assert.match(
          text,
          mode === "immediate"
            ? /action_busy/
            : mode === "cancel"
              ? /cancel|abort/i
              : /timeout/,
        );
        assert.equal(await count(), before);
        if (mode === "immediate")
          assert(
            Date.now() - began < 1500,
            "default contention waited unexpectedly",
          );
      }
      if (!released) {
        await release();
        released = true;
      }
      await Bun.sleep(100);
      assert.equal(
        await count(),
        before + (mode === "wait" ? 1 : 0),
        "cancelled work ran after lock release",
      );
      scenarios.push({
        scenario: `native input ${mode}`,
        ms: Date.now() - began,
        count: await count(),
      });
    } finally {
      if (!released) await release();
    }
  }
}
