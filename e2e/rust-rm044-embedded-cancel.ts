// Raw stdio sends cancellation after a real native receipt. rmcp suppresses the cancelled reply;
// correlated production diagnostics, never an invented public envelope, establish the outcome.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { MenuProbeState } from "./rust-menu-probes.js";
import { eventually } from "./rust-system-lifecycle-helpers.js";

type RpcReply = {
  id?: number;
  error?: unknown;
  result?: {
    isError?: boolean;
    content?: { type: string; text?: string }[];
    structuredContent?: { code?: string; outcome?: string; message?: string };
  };
};

export async function verifyEmbeddedCancellation(h: {
  bundleId: string;
  fixtureState: string;
  readState: () => Promise<MenuProbeState>;
  probe: (mode: string) => Promise<unknown>;
  records: Record<string, unknown>[];
}) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  await h.probe("dispatch-delay");
  const before = await h.readState();
  const tracePath = resolve(
    dirname(h.fixtureState),
    "embedded-cancel-trace.jsonl",
  );
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        entry[0] !== "MACOS_COMPUTER_USE_ENGINE_SOCKET",
    ),
  );
  const child = spawn(resolve(import.meta.dir, "../dist/mcu-server"), [], {
    env: {
      ...environment,
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "0",
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.macos-computer-use.rm044-embedded.${process.pid}`,
      MACOS_COMPUTER_USE_TRACE_FILE: tracePath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let buffer = "";
  const messages: RpcReply[] = [];
  const pending = new Map<
    number,
    { done: (reply: RpcReply) => void; fail: (error: unknown) => void }
  >();
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-8000);
  });
  child.stdin.on("error", (error) => {
    stderr = `${stderr}\nstdin: ${String(error)}`.slice(-8000);
  });
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const reply = JSON.parse(line) as RpcReply;
        messages.push(reply);
        if (reply.id !== undefined) pending.get(reply.id)?.done(reply);
      } catch (error) {
        for (const item of pending.values()) item.fail(error);
      }
      newline = buffer.indexOf("\n");
    }
  });
  child.on("error", (error) => {
    for (const item of pending.values()) item.fail(error);
  });
  const exited = new Promise<number | null>((done) =>
    child.once("close", (code) => {
      for (const item of pending.values())
        item.fail(new Error(`embedded server exited ${code}: ${stderr}`));
      done(code);
    }),
  );
  const send = (value: unknown) =>
    child.stdin.write(`${JSON.stringify(value)}\n`);
  function request(id: number, method: string, params: unknown) {
    const reply = new Promise<RpcReply>((done, fail) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(new Error(`raw MCP ${method} timed out`));
      }, 20_000);
      pending.set(id, {
        done: (value) => {
          clearTimeout(timer);
          pending.delete(id);
          done(value);
        },
        fail: (error) => {
          clearTimeout(timer);
          pending.delete(id);
          fail(error);
        },
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
    void reply.catch(() => {});
    return reply;
  }
  const evidence: Record<string, unknown> = {
    tracePath,
    traceEvidence: { status: "unverified until clean owned-server shutdown" },
  };
  let failure: unknown;
  type Event = {
    event: string;
    traceId?: string;
    spanId?: string;
    unixMicros: number;
    fields?: { operation?: string; outcome?: string; errorCode?: string };
  };
  try {
    assert.equal(
      (
        await request(1, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "rm044-embedded-cancel", version: "1" },
        })
      ).error,
      undefined,
    );
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const requestStartedAt = Date.now();
    evidence.requestStartedAt = requestStartedAt;
    const call = request(2, "tools/call", {
      name: "mcu_rust_menu",
      arguments: {
        action: "invoke",
        app: h.bundleId,
        path: ["Guard Probes", "Stalled Command"],
      },
    });
    let arrived = false;
    void call.then(
      () => {
        arrived = true;
      },
      () => {},
    );
    const entered = await eventually(
      h.readState,
      (state) => state.menuDispatchStarted,
      "real menu command entered the delayed native callback",
    );
    assert.equal(entered.invocations.length, before.invocations.length + 1);
    const cancellationSent = !arrived;
    const cancelledAt = Date.now();
    Object.assign(evidence, { entered, cancellationSent, cancelledAt });
    if (cancellationSent)
      send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 2, reason: "native dispatch receipt observed" },
      });
    if (cancellationSent)
      pending
        .get(2)
        ?.fail(
          new Error("rmcp intentionally suppresses cancelled request replies"),
        );
    const settled = await eventually(
      h.readState,
      (state) => state.menuDispatchCompleted,
      "native delayed callback settled without another dispatch",
    );
    assert.equal(settled.invocations.length, before.invocations.length + 1);
    Object.assign(evidence, {
      settled,
      callbackCompletedObservedAt: Date.now(),
      publicEnvelopeEvidence:
        "source/static only: rmcp suppresses accepted cancellation replies",
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    child.stdin.end();
    await eventually(
      async () => child.exitCode ?? child.signalCode,
      (value) => value !== null,
      "owned embedded MCP process exited",
    ).catch(() => {
      child.kill("SIGTERM");
    });
    const exitCode = await exited;
    const record: Record<string, unknown> = {
      scenario: "embedded post-dispatch cancellation",
      ...evidence,
      messages,
      stderr,
      exitCode,
    };
    h.records.push(record);
    try {
      if (!failure) {
        assert.equal(
          exitCode,
          0,
          "owned embedded server exited gracefully and flushed telemetry",
        );
        const text = await readFile(tracePath, "utf8");
        const events = text
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Event);
        const starts = events.filter(
          (event) =>
            event.event === "span_start" &&
            event.fields?.operation === "mcp.rust_menu" &&
            event.unixMicros >= Number(record.requestStartedAt) * 1000 &&
            event.unixMicros <= (Number(record.cancelledAt) + 1) * 1000,
        );
        record.traceEvidence = {
          status: "read after graceful shutdown",
          starts,
        };
        assert.equal(starts.length, 1);
        const start = starts[0];
        assert(start?.traceId && start.spanId);
        const terminal = events.find(
          (event) =>
            event.event === "span_end" &&
            event.traceId === start.traceId &&
            event.spanId === start.spanId,
        );
        assert.equal(terminal?.fields?.outcome, "unknown");
        const timeoutEvent = events.find(
          (event) =>
            event.event === "engine_cancellation_wait_expired" &&
            event.traceId === start.traceId,
        );
        const fiveSecondTimeoutObserved = timeoutEvent !== undefined;
        if (timeoutEvent) {
          assert(record.cancellationSent);
          assert(
            timeoutEvent.unixMicros - Number(record.cancelledAt) * 1000 >=
              4_500_000,
          );
          assert.equal(
            timeoutEvent.fields?.errorCode,
            "engine_cancellation_outcome_unknown",
          );
          assert.equal(timeoutEvent.fields?.outcome, "unknown");
        }
        Object.assign(record, {
          fiveSecondTimeoutObserved,
          exactTimeoutEvidence: fiveSecondTimeoutObserved
            ? "observed in flushed diagnostic"
            : "unproven: native AX returned its earlier terminal error",
          traceEvidence: {
            status: "verified after graceful shutdown",
            start,
            terminal,
            timeoutEvent,
          },
        });
      }
    } finally {
      await h.probe("normal");
    }
  }
}
