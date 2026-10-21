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
  let evidence: Record<string, unknown> = {};
  type Event = {
    event: string;
    traceId?: string;
    fields?: { operation?: string; outcome?: string; errorCode?: string };
  };
  const events = async (): Promise<Event[]> => {
    const text = await readFile(tracePath, "utf8").catch(() => "");
    return text
      .slice(0, text.lastIndexOf("\n"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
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
    const starts = await eventually(
      events,
      (values) =>
        values.some(
          (event) =>
            event.event === "span_start" &&
            event.fields?.operation === "mcp.rust_menu",
        ),
      "embedded menu span started",
    );
    const traceId = starts.find(
      (event) =>
        event.event === "span_start" &&
        event.fields?.operation === "mcp.rust_menu",
    )?.traceId;
    assert(traceId);
    const cancellationSent = !arrived;
    const cancelledAt = performance.now();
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
    const terminalEvents = await eventually(
      events,
      (values) =>
        values.some(
          (event) =>
            event.event === "span_end" &&
            event.traceId === traceId &&
            event.fields?.operation === "mcp.rust_menu",
        ),
      "correlated embedded terminal diagnostic",
    );
    const terminal = terminalEvents.find(
      (event) =>
        event.event === "span_end" &&
        event.traceId === traceId &&
        event.fields?.operation === "mcp.rust_menu",
    );
    const cancellationMs = performance.now() - cancelledAt;
    assert.equal(terminal?.fields?.outcome, "unknown");
    const timeoutEvent = terminalEvents.find(
      (event) =>
        event.event === "engine_cancellation_wait_expired" &&
        event.traceId === traceId,
    );
    const fiveSecondTimeoutObserved = timeoutEvent !== undefined;
    const atReply = await h.readState();
    if (fiveSecondTimeoutObserved) {
      assert(cancellationSent);
      assert(cancellationMs >= 4500);
      assert.equal(
        timeoutEvent?.fields?.errorCode,
        "engine_cancellation_outcome_unknown",
      );
      assert.equal(timeoutEvent?.fields?.outcome, "unknown");
      assert.equal(atReply.menuDispatchCompleted, false);
    }
    const settled = await eventually(
      h.readState,
      (state) => state.menuDispatchCompleted,
      "native delayed callback settled without another dispatch",
    );
    assert.equal(settled.invocations.length, before.invocations.length + 1);
    evidence = {
      entered,
      cancellationSent,
      cancellationMs,
      terminal,
      timeoutEvent,
      atReply,
      settled,
      fiveSecondTimeoutObserved,
      tracePath,
      publicEnvelopeEvidence:
        "source/static only: rmcp suppresses accepted cancellation replies",
      exactTimeoutEvidence: fiveSecondTimeoutObserved
        ? "observed"
        : "unproven: native AX returned its earlier terminal error",
    };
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
    h.records.push({
      scenario: "embedded post-dispatch cancellation",
      ...evidence,
      messages,
      stderr,
      exitCode,
    });
    await h.probe("normal");
  }
}
