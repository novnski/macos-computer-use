import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type createJsConnection, resultText } from "./rust-js-connection.js";

type Trace = {
  traceId: string;
  spanId: string;
  runId: string;
  suite: string;
  taskId: string;
  episodeId: string;
};

type Event = Trace & {
  component: string;
  event: string;
  parentSpanId?: string;
  fields?: { operation?: string; outcome?: string };
};

const traceMeta = (trace: Trace) => ({
  "dev.novnski.macos-computer-use/trace": { version: 1, trace },
});

export async function verifyJsCorrelation(
  connection: ReturnType<typeof createJsConnection>,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only suite");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const makeTrace = (taskId: string): Trace => ({
    traceId: randomUUID(),
    spanId: randomUUID(),
    runId: "rust-js-correlation",
    suite: "rust-js",
    taskId,
    episodeId: "single",
  });
  const cases = [
    { taskId: "concurrent-a", code: "Promise.resolve(11)", outcome: "success" },
    { taskId: "concurrent-b", code: "Promise.resolve(22)", outcome: "success" },
  ].map((item) => ({ ...item, trace: makeTrace(item.taskId) }));
  const failure = {
    taskId: "failure",
    outcome: "error",
    trace: makeTrace("failure"),
  };
  const timeout = {
    taskId: "timeout",
    outcome: "timeout",
    trace: makeTrace("timeout"),
  };
  const reset = {
    taskId: "reset",
    outcome: "success",
    operation: "mcp.rust_js_reset",
    trace: makeTrace("reset"),
  };
  const expected = [
    ...cases.map((item) => ({ ...item, operation: "mcp.rust_js" })),
    { ...failure, operation: "mcp.rust_js" },
    { ...timeout, operation: "mcp.rust_js" },
    reset,
  ];
  const { client, transport, tracePath } = connection;
  try {
    await client.connect(transport);
    const concurrent = await Promise.all(
      cases.map((item) =>
        client.callTool({
          name: "mcu_rust_js",
          arguments: { code: item.code },
          _meta: traceMeta(item.trace),
        }),
      ),
    );
    for (const result of concurrent)
      assert.notEqual(result.isError, true, resultText(result));
    const failed = await client.callTool({
      name: "mcu_rust_js",
      arguments: { code: "throw new Error('correlation-fixture')" },
      _meta: traceMeta(failure.trace),
    });
    assert.equal(failed.isError, true);
    const timedOut = await client.callTool({
      name: "mcu_rust_js",
      arguments: { code: "while (true) {}", timeout_ms: 50 },
      _meta: traceMeta(timeout.trace),
    });
    assert.equal(timedOut.isError, true);
    const resetResult = await client.callTool({
      name: "mcu_rust_js_reset",
      arguments: {},
      _meta: traceMeta(reset.trace),
    });
    assert.notEqual(resetResult.isError, true, resultText(resetResult));
  } finally {
    await client.close().catch(() => {});
  }
  let events: Event[] = [];
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    events = (await readFile(tracePath, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Event);
    if (
      expected.every((item) =>
        events.some(
          (event) =>
            event.traceId === item.trace.traceId && event.event === "span_end",
        ),
      )
    )
      break;
    await Bun.sleep(10);
  }
  for (const item of expected) {
    const event = events.find(
      (value) =>
        value.traceId === item.trace.traceId && value.event === "span_end",
    );
    assert.ok(event, `missing correlated ${item.taskId} span`);
    assert.equal(event.component, "mcu-server");
    assert.equal(event.parentSpanId, item.trace.spanId);
    assert.equal(event.fields?.operation, item.operation);
    assert.equal(event.fields?.outcome, item.outcome);
    for (const field of ["runId", "suite", "taskId", "episodeId"] as const)
      assert.equal(event[field], item.trace[field]);
  }
  return Object.fromEntries(
    expected.map((item) => [
      item.taskId,
      { traceId: item.trace.traceId, outcome: item.outcome },
    ]),
  );
}
