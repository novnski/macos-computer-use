// Called only by the rust-telemetry VM suite. Real MCP -> gateway -> server -> app -> fixture.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";
import { gatewayDir, socketPath } from "./socket-dir.js";

type Event = {
  component: string;
  event: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  runId?: string;
  suite?: string;
  taskId?: string;
  episodeId?: string;
  fields?: { operation?: string; outcome?: string };
};
async function eventually(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(label);
    await Bun.sleep(25); // Await readiness, never a fixed startup delay.
  }
}

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function telemetryCorrelation(
  root: string,
  artifact: string,
  baseEnv: Record<string, string>,
) {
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
    "telemetry correlation requires an actual E2E VM",
  );
  const run = promisify(execFile);
  const directory = resolve(artifact, "private");
  const bundle = resolve(artifact, "Batch Fixture.app");
  const bundleId = "dev.novnski.macos-computer-use.fixture.telemetry";
  const fixtureState = resolve(directory, "fixture.json");
  const engineSocket = socketPath("engine.sock");
  const gatewayDirectory = gatewayDir("telemetry");
  const ready = resolve(directory, "engine-ready");
  const stop = resolve(directory, "engine-stop");
  const trace = resolve(directory, "correlation.jsonl");
  await mkdir(resolve(bundle, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/BatchFixture.swift",
      "-o",
      resolve(bundle, "Contents/MacOS/batch-fixture"),
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(bundle, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(bundle);
  const userFront = frontmostApp();
  const fixture = await launchInBackground(
    bundle,
    [fixtureState],
    async () => JSON.parse(await readFile(fixtureState, "utf8")).pid as number,
  );
  const env = privateEngineEnvironment(root, {
    ...baseEnv,
    MACOS_COMPUTER_USE_TRACE_FILE: trace,
    MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_GATEWAY_RUNTIME: "rust",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_RUST_SERVER: resolve(root, "dist/mcu-server"),
    MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    MACOS_COMPUTER_USE_READY_FILE: ready,
    MACOS_COMPUTER_USE_STOP_FILE: stop,
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDirectory,
    // Deliberately unusable compatibility paths prove the real Rust session backend.
    MACOS_COMPUTER_USE_NODE_PATH: "/does-not-exist/node",
    MACOS_COMPUTER_USE_LEGACY_SERVER: "/does-not-exist/server.js",
  });
  const app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const appExit = new Promise<void>((done) => app.once("exit", () => done()));
  let daemon: ReturnType<typeof spawn> | undefined;
  let daemonExit: Promise<void> | undefined;
  const client = new Client({ name: "rust-telemetry-e2e", version: "1" });
  let opened = "";
  const incoming = {
    traceId: randomUUID(),
    spanId: randomUUID(),
    runId: "metadata-run",
  };
  const invalidTraceId = randomUUID();
  const gatewayIncoming = {
    traceId: randomUUID(),
    spanId: randomUUID(),
    runId: "gateway-metadata-run",
    suite: "gateway-metadata-suite",
    taskId: "gateway-metadata-task",
    episodeId: "gateway-metadata-episode",
  };
  const unknownTool = "private_key_canary_6A7B";
  const failedIncoming = {
    ...gatewayIncoming,
    traceId: randomUUID(),
    spanId: randomUUID(),
  };
  const sequenceTraces = ["wait", "batch", "workflow"].map((operation) => ({
    operation,
    trace: { ...gatewayIncoming, traceId: randomUUID(), spanId: randomUUID() },
  }));
  const postRm044Routes = [
    {
      operation: "menu",
      tool: "macos_menu",
      arguments: { action: "list", app: `${bundleId}.missing` },
    },
    {
      operation: "screenshot",
      tool: "macos_screenshot",
      arguments: { displayId: 4_294_967_295 },
    },
    {
      operation: "record",
      tool: "macos_record",
      arguments: { action: "status" },
    },
    {
      operation: "permissions",
      tool: "macos_permissions",
      arguments: {},
    },
  ].map((route) => ({
    ...route,
    trace: { ...gatewayIncoming, traceId: randomUUID(), spanId: randomUUID() },
  }));
  try {
    await eventually(
      async () => Boolean(await stat(ready).catch(() => undefined)),
      "engine host not ready",
    );
    const direct = new Client({ name: "telemetry-metadata-e2e", version: "1" });
    try {
      await direct.connect(
        new StdioClientTransport({
          command: resolve(root, "dist/mcu-server"),
          env,
          stderr: "pipe",
        }),
      );
      await direct.callTool({
        name: "macos_permissions",
        arguments: {},
        _meta: {
          "dev.novnski.macos-computer-use/trace": {
            version: 1,
            trace: incoming,
          },
        },
      });
      await direct.callTool({
        name: "macos_permissions",
        arguments: {},
        _meta: {
          "dev.novnski.macos-computer-use/trace": {
            version: 1,
            trace: {
              ...incoming,
              traceId: invalidTraceId,
              runId: "private invalid label with spaces",
            },
          },
        },
      });
    } finally {
      await direct.close();
    }
    daemon = spawn(resolve(root, "dist/mcu-gateway"), ["--daemon"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    daemonExit = new Promise<void>((done) =>
      daemon?.once("exit", () => done()),
    );
    await eventually(
      async () =>
        Boolean(
          await stat(resolve(gatewayDirectory, "ipc.sock")).catch(
            () => undefined,
          ),
        ),
      "gateway not ready",
    );
    const transport = new StdioClientTransport({
      command: resolve(root, "dist/mcu-gateway"),
      env,
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    await client.connect(transport);
    const openedResult = await client.callTool({
      name: "session_open",
      arguments: {},
    });
    const text = openedResult.content.find(
      (item) => item.type === "text",
    )?.text;
    assert.equal(openedResult.isError, false, text ?? "session open failed");
    opened = JSON.parse(String(text ?? "{}")).session_id as string;
    assert.ok(opened);
    const refused = await client
      .callTool({ name: unknownTool, arguments: {} })
      .catch(() => undefined);
    if (refused) assert.equal(refused.isError, true);
    const observed = await client.callTool(
      {
        name: "macos_observe",
        arguments: { session_id: opened, app: bundleId, limit: 10 },
        _meta: {
          "dev.novnski.macos-computer-use/trace": {
            version: 1,
            trace: gatewayIncoming,
          },
        },
      },
      { timeout: 30_000 },
    );
    assert.equal(observed.isError, false, JSON.stringify(observed));
    for (const { operation, trace: sequenceTrace } of sequenceTraces) {
      const refusedSequence = await client.callTool({
        name: `macos_${operation}`,
        arguments:
          operation === "wait"
            ? {
                session_id: opened,
                app: `${bundleId}.missing`,
                conditions: [
                  {
                    kind: "element",
                    state: "appears",
                    match: { identifier: "batch.increment", exact: true },
                  },
                ],
                timeoutMs: 1000,
              }
            : operation === "batch"
              ? {
                  session_id: opened,
                  app: bundleId,
                  observationId: "00000000-0000-4000-8000-000000000000",
                  steps: [{ type: "click", elementId: "0" }],
                }
              : {
                  session_id: opened,
                  action: "run",
                  name: "telemetry-missing-workflow",
                },
        _meta: {
          "dev.novnski.macos-computer-use/trace": {
            version: 1,
            trace: sequenceTrace,
          },
        },
      });
      assert.equal(
        refusedSequence.isError,
        true,
        `${operation} refuses missing authority/app`,
      );
    }
    for (const route of postRm044Routes) {
      await client.callTool(
        {
          name: route.tool,
          arguments: { session_id: opened, ...route.arguments },
          _meta: {
            "dev.novnski.macos-computer-use/trace": {
              version: 1,
              trace: route.trace,
            },
          },
        },
        { timeout: 30_000 },
      );
    }
    const failed = await client.callTool({
      name: "macos_observe",
      arguments: { session_id: opened, app: `${bundleId}.missing`, limit: 10 },
      _meta: {
        "dev.novnski.macos-computer-use/trace": {
          version: 1,
          trace: failedIncoming,
        },
      },
    });
    assert.equal(
      failed.isError,
      true,
      "missing app returns an upstream MCP tool error",
    );
    const closed = await client.callTool({
      name: "session_close",
      arguments: { session_id: opened },
    });
    assert.equal(closed.isError, false);
    opened = "";
    await client.close();
    await run(resolve(root, "dist/mcu-gateway"), ["--stop"], {
      env,
      timeout: 10_000,
    });
    await bounded(daemonExit, "gateway did not stop");
    await writeFile(stop, "stop\n");
    await bounded(appExit, "engine did not stop");
    assertUserFocusKept(userFront, "telemetry correlation");
    const files = (await readdir(directory)).filter(
      (file) =>
        file.startsWith("correlation.jsonl") && !file.endsWith(".owner"),
    );
    const events: Event[] = [];
    for (const file of files) {
      const source = await readFile(resolve(directory, file), "utf8");
      events.push(
        ...source
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Event),
      );
    }
    const inherited = events.find(
      (event) =>
        event.traceId === incoming.traceId &&
        event.event === "span_end" &&
        event.component === "mcu-server" &&
        event.fields?.operation === "mcp.macos_permissions",
    );
    assert.equal(JSON.stringify(events).includes(unknownTool), false);
    assert.equal(inherited?.parentSpanId, incoming.spanId);
    assert.equal(inherited?.runId, "metadata-run");
    assert.equal(
      events.some((event) => event.traceId === invalidTraceId),
      false,
    );
    const proxy = events.find(
      (event) =>
        event.component === "mcu-gateway-proxy" &&
        event.event === "span_end" &&
        event.fields?.operation === "mcp.macos_observe",
    );
    assert.ok(proxy?.traceId, "gateway proxy recorded observe span");
    assert.equal(proxy.traceId, gatewayIncoming.traceId);
    assert.equal(proxy.parentSpanId, gatewayIncoming.spanId);
    const correlated = events.filter(
      (event) => event.traceId === proxy.traceId && event.event === "span_end",
    );
    for (const component of [
      "mcu-gateway-proxy",
      "mcu-gateway-daemon",
      "mcu-server",
      "mcu-app",
    ])
      assert.ok(
        correlated.some((event) => event.component === component),
        `missing correlated ${component}`,
      );
    const spanIds = new Set(correlated.map((event) => event.spanId));
    for (const event of correlated) {
      if (event.component !== "mcu-gateway-proxy")
        assert.ok(
          spanIds.has(event.parentSpanId),
          `missing parent of ${event.component}`,
        );
      assert.equal(event.runId, gatewayIncoming.runId);
      assert.equal(event.suite, gatewayIncoming.suite);
      assert.equal(event.taskId, gatewayIncoming.taskId);
      assert.equal(event.episodeId, gatewayIncoming.episodeId);
    }
    const failedSpans = events.filter(
      (event) =>
        event.traceId === failedIncoming.traceId && event.event === "span_end",
    );
    for (const component of [
      "mcu-gateway-proxy",
      "mcu-gateway-daemon",
      "mcu-server",
      "mcu-app",
    ])
      assert.ok(
        failedSpans.some(
          (event) =>
            event.component === component && event.fields?.outcome === "error",
        ),
        `missing failed tool span from ${component}`,
      );
    assert.ok(failedSpans.length >= 4);
    const sequenceSpanCounts: Record<string, number> = {};
    for (const { operation, trace: sequenceTrace } of sequenceTraces) {
      const spans = events.filter(
        (event) =>
          event.traceId === sequenceTrace.traceId && event.event === "span_end",
      );
      const proxySpan = spans.find(
        (event) => event.component === "mcu-gateway-proxy",
      );
      assert.equal(proxySpan?.parentSpanId, sequenceTrace.spanId);
      const spanIds = new Set(spans.map((event) => event.spanId));
      for (const component of [
        "mcu-gateway-proxy",
        "mcu-gateway-daemon",
        "mcu-server",
        "mcu-app",
      ]) {
        const span = spans.find((event) => event.component === component);
        assert.ok(span, `${operation} missing correlated ${component}`);
        if (component !== "mcu-gateway-proxy")
          assert.ok(
            spanIds.has(span.parentSpanId),
            `${operation} missing parent of ${component}`,
          );
        for (const field of ["runId", "suite", "taskId", "episodeId"] as const)
          assert.equal(span[field], sequenceTrace[field]);
      }
      assert.equal(
        spans.find((event) => event.component === "mcu-server")?.fields
          ?.operation,
        `mcp.macos_${operation}`,
      );
      sequenceSpanCounts[operation] = spans.length;
    }
    const postRm044SpanCounts: Record<string, number> = {};
    for (const route of postRm044Routes) {
      const spans = events.filter(
        (event) =>
          event.traceId === route.trace.traceId && event.event === "span_end",
      );
      const proxySpan = spans.find(
        (event) => event.component === "mcu-gateway-proxy",
      );
      assert.equal(proxySpan?.parentSpanId, route.trace.spanId);
      const spanIds = new Set(spans.map((event) => event.spanId));
      for (const component of [
        "mcu-gateway-proxy",
        "mcu-gateway-daemon",
        "mcu-server",
        "mcu-app",
      ]) {
        const span = spans.find((event) => event.component === component);
        assert.ok(span, `${route.operation} missing correlated ${component}`);
        if (component !== "mcu-gateway-proxy")
          assert.ok(
            spanIds.has(span.parentSpanId),
            `${route.operation} missing parent of ${component}`,
          );
        for (const field of ["runId", "suite", "taskId", "episodeId"] as const)
          assert.equal(span[field], route.trace[field]);
      }
      assert.equal(
        spans.find((event) => event.component === "mcu-server")?.fields
          ?.operation,
        `mcp.macos_${route.operation}`,
      );
      postRm044SpanCounts[route.operation] = spans.length;
    }
    return {
      traceId: proxy.traceId,
      components: correlated.map((event) => event.component),
      spanCount: correlated.length,
      traceFiles: files,
      failedTraceId: failedIncoming.traceId,
      failedSpanCount: failedSpans.length,
      sequenceSpanCounts,
      postRm044SpanCounts,
    };
  } finally {
    if (opened)
      await client
        .callTool({ name: "session_close", arguments: { session_id: opened } })
        .catch(() => {});
    await client.close().catch(() => {});
    if (daemon?.exitCode === null) {
      await run(resolve(root, "dist/mcu-gateway"), ["--stop"], {
        env,
        timeout: 5_000,
      }).catch(() => daemon?.kill("SIGTERM"));
      await bounded(
        daemonExit ?? Promise.resolve(),
        "gateway cleanup did not stop",
      ).catch(() => daemon?.kill("SIGKILL"));
    }
    if (app.exitCode === null) {
      await writeFile(stop, "stop\n");
      await bounded(appExit, "engine cleanup did not stop").catch(() =>
        app.kill("SIGKILL"),
      );
    }
    fixture.kill();
    await bounded(fixture.exited, "fixture did not stop");
  }
}
