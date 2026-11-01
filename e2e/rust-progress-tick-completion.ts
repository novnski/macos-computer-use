// VM-only: hold a real engine terminal until the owned MCP peer's progress tick is due.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { batchFaultProxy } from "./rust-native-batch-fault-proxy.js";
import { eventually } from "./rust-startup-install-wire.js";

type ToolResponse = Awaited<ReturnType<Client["callTool"]>>;
type Trace = { event?: string };

export async function tickMeetsRealCompletion(input: {
  client: Client;
  transport: StdioClientTransport;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  root: string;
  artifact: string;
  trace: string;
  app: string;
  observe: (
    client: Client,
  ) => Promise<{ observation: { observationId: string } }>;
  parse: (reply: ToolResponse) => { ok: boolean };
  readState: () => Promise<{ count: number }>;
}) {
  const pid = input.transport.pid;
  assert(pid && pid > 0 && pid !== process.pid);
  const command = execFileSync(
    "/bin/ps",
    ["-p", String(pid), "-o", "command="],
    { encoding: "utf8" },
  ).trim();
  assert(
    command.startsWith(resolve(input.root, "dist/mcu-server")),
    "stop only the exact owned MCP child",
  );
  const path = resolve(input.artifact, "tick-completion-case.json");
  const attempts: Record<string, unknown>[] = [];
  const events = async () =>
    (await readFile(input.trace, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Trace];
        } catch {
          return [];
        }
      });
  const signals = (items: Trace[]) =>
    items.filter(
      (item) =>
        item.event === "mcp_progress_frame_started" ||
        item.event === "mcp_progress_output_suppressed",
    ).length;
  let stopped = false,
    witnessed = false,
    failure: unknown;
  try {
    for (let attempt = 0; attempt < 8 && !witnessed; attempt++) {
      const observed = await input.observe(input.client);
      const before = { ...input.proxy.receipt };
      const priorSignals = signals(await events());
      const notes: unknown[] = [];
      const started = performance.now();
      const pending = input.client
        .callTool(
          {
            name: "macos_batch",
            arguments: {
              app: input.app,
              observationId: observed.observation.observationId,
              steps: [{ type: "wait", ms: 250 }],
            },
          },
          { timeout: 12000, onprogress: (note) => notes.push(note) },
        )
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error: String(error) }),
        );
      // The terminal and event must be real; nothing is synthesized by the proxy.
      await eventually(
        async () => input.proxy.receipt,
        (value) =>
          value.heldTerminals === before.heldTerminals + 1 &&
          value.progressFrames > before.progressFrames &&
          value.batchTerminalHeld,
        "real batch progress and real terminal held",
        7000,
      );
      const heldAtMs = performance.now() - started;
      if (heldAtMs >= 700) {
        await input.proxy.releaseHeldBatch();
        const result = await pending;
        assert("result" in result && input.parse(result.result).ok);
        await Bun.sleep(300);
        attempts.push({
          attempt,
          heldAtMs,
          controlled: false,
          reason: "terminal was not held before the first tick",
        });
        await writeFile(
          path,
          JSON.stringify(
            { status: "in_progress", trace: input.trace, attempts },
            null,
            2,
          ),
        );
        continue;
      }
      let releasedAtMs = 0;
      try {
        await Bun.sleep(Math.max(0, 800 - (performance.now() - started)));
        process.kill(pid, "SIGSTOP");
        stopped = true;
        // The handler started before its progress event was received (<700ms). By 2s its
        // one-second timer is due while the exact terminal is also queued on the socket.
        await Bun.sleep(Math.max(0, 2000 - (performance.now() - started)));
        releasedAtMs = performance.now() - started;
        await Promise.race([
          input.proxy.releaseHeldBatch(),
          Bun.sleep(1500).then(() => {
            throw new Error(
              "real held terminal could not be queued while the peer was stopped",
            );
          }),
        ]);
      } finally {
        if (stopped) {
          process.kill(pid, "SIGCONT");
          stopped = false;
        }
      }
      const reply = await pending;
      assert(
        "result" in reply && input.parse(reply.result).ok,
        "the genuine terminal survives the tick/completion overlap",
      );
      await Bun.sleep(300);
      const traceEvents = await events();
      assert(
        !traceEvents.some(
          (event) => event.event === "mcp_progress_output_aborted",
        ),
        "healthy completion did not abort the MCP session",
      );
      witnessed = signals(traceEvents) > priorSignals;
      attempts.push({
        attempt,
        heldAtMs,
        releasedAtMs,
        controlled: true,
        witnessedTickSide: witnessed,
        notes,
        proxy: { ...input.proxy.receipt },
      });
      await writeFile(
        path,
        JSON.stringify(
          { status: "in_progress", trace: input.trace, attempts },
          null,
          2,
        ),
      );
    }
    assert(
      witnessed,
      "unverified: no controlled attempt observed a tick-side progress event or suppression",
    );
    assert.equal(
      input.proxy.receipt.batchRequests,
      attempts.length,
      "one actual request per wait-only attempt",
    );
    assert.equal(
      input.proxy.receipt.realCompletedTerminals,
      attempts.length,
      "every attempt forwarded a real completed engine terminal",
    );
    assert.equal(input.proxy.receipt.releasedBatchTerminals, attempts.length);
    assert.equal(
      (await input.readState()).count,
      0,
      "wait-only overlap dispatched no fixture input",
    );
    await input.observe(input.client);
    return {
      name: "tick-meets-real-batch-completion",
      status: "passed",
      path,
      trace: input.trace,
      attempts,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (stopped) {
      try {
        process.kill(pid, "SIGCONT");
      } catch {}
    }
    await writeFile(
      path,
      JSON.stringify(
        {
          status: failure ? "failed_or_unverified" : "passed",
          error: failure ? String(failure) : undefined,
          trace: input.trace,
          attempts,
        },
        null,
        2,
      ),
    );
  }
}
