// RM-050 E2E: the real Rust MCP process, never an in-process engine mock or host UI.
// Failure inventory: lost/redeclared bindings, scope rewrites inside strings/functions, async
// errors becoming timeouts, unbounded output, stale queued effects after reset/timeout/cancel,
// failed-cell timers leaking to later cells, session sharing, and an accidental Node fallback.
// Async review failures: final thenables are not settled, timer thenables need a nonexistent
// .catch, rejected detached jobs report success, and saved pending continuations act in later cells.
// Final audit failures: mutable primordials retain old timers or hijack private jobs/scanning,
// JSON hooks bypass validation, deep/oversized arguments cross the bridge, and inspection invokes
// function coercion or inherited descriptor getters.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("rust-js runs only in a verified VM via scripts/vm-e2e.ts");

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-js-${Date.now()}`);
await mkdir(artifact, { recursive: true, mode: 0o700 });
const binary =
  process.env.MACOS_COMPUTER_USE_RUST_SERVER ??
  resolve(root, "dist/mcu-server");
const trace = resolve(artifact, "trace.jsonl");
const evidence: unknown[] = [];
const connect = async (suffix: string) => {
  const client = new Client({ name: `rust-js-${suffix}`, version: "1" });
  const tracePath =
    suffix === "main" ? trace : resolve(artifact, `${suffix}-trace.jsonl`);
  const transport = new StdioClientTransport({
    command: binary,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "0",
      MACOS_COMPUTER_USE_TRACE_FILE: tracePath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  return { client, transport, tracePath, stderr: () => stderr };
};
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const text = (result: ToolResult) =>
  result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
const { client, stderr } = await connect("main");
let other: Client | undefined;
let outcome = "failed";
let failure: string | undefined;
const run = async (code: string, timeout_ms = 3000) => {
  const started = Date.now();
  const result = await client.callTool({
    name: "mcu_rust_js",
    arguments: { code, timeout_ms },
  });
  evidence.push({ code: code.slice(0, 180), ms: Date.now() - started, result });
  return result;
};
const ok = async (code: string, expected: RegExp) => {
  const result = await run(code);
  assert.notEqual(result.isError, true, text(result));
  assert.match(text(result), expected);
};
const starts = async (tracePath = trace) =>
  (await readFile(tracePath, "utf8").catch(() => ""))
    .split("\n")
    .filter(
      (line) => line.includes('"span_start"') && line.includes('"mcp.rust_js"'),
    ).length;
const waitStarts = async (count: number, tracePath = trace) => {
  const deadline = Date.now() + 5000;
  while ((await starts(tracePath)) < count) {
    assert.ok(Date.now() < deadline, `server accepted ${count} JS calls`);
    await Bun.sleep(10);
  }
};
try {
  const catalog = await client.listTools();
  const javascript = catalog.tools.find((tool) => tool.name === "mcu_rust_js");
  assert.ok(javascript);
  assert.deepEqual(javascript.inputSchema.required, ["code"]);
  assert.deepEqual(
    Object.keys(javascript.inputSchema.properties ?? {}).sort(),
    ["code", "timeout_ms"],
  );
  assert.equal(javascript.inputSchema.additionalProperties, false);
  assert.ok(catalog.tools.some((tool) => tool.name === "mcu_rust_js_reset"));
  await ok("const number = 2; let bag = { n: 3 }; number + bag.n", /^5$/);
  await ok("let number = 7; const bag = { n: 4 }; number + bag.n", /^11$/);
  await ok("number + bag.n", /^11$/);
  await ok(
    "const { a, b: alias } = { a: 3, b: 5 }; const [first] = [7]; a + alias + first",
    /^15$/,
  );
  await ok(
    "class Item { value() { return 4; } }; function answer() { const local = 6; return local; }; new Item().value() + answer()",
    /^10$/,
  );
  await ok(
    "class Item { value() { return 8; } }; function answer() { return 1; }; new Item().value() + answer()",
    /^9$/,
  );
  await ok(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact source for the embedded evaluator.
    "const literal = `const return ${'let'} ${(() => { const inner = 3; return inner; })()}`; const re = /let|const/; re.test(literal)",
    /^true$/,
  );
  await ok("if (true) return 23; throw new Error('unreachable')", /^23$/);
  await ok("const awaited = await Promise.resolve(19); awaited", /^19$/);
  await ok("awaited + 1", /^20$/);
  await ok("Promise.resolve(31)", /^31$/);
  await ok("({ then(resolve) { resolve(41) } })", /^41$/);
  for (const code of [
    "({ get then() { throw new Error('then-getter-marker') } })",
    "new Proxy({}, { get() { throw new Error('proxy-marker') } })",
    "new Proxy({}, { ownKeys() { throw new Error('proxy-marker') } })",
  ]) {
    const result = await run(code);
    assert.equal(result.isError, true);
    assert.match(
      text(result),
      /javascript_exception:.*(?:then-getter|proxy)-marker/,
    );
  }
  await ok(
    "queueMicrotask(() => nodeRepl.write('microtask-finished'))",
    /microtask-finished/,
  );
  await ok(
    "await new Promise(resolve => setTimeout(resolve, 15)); nodeRepl.write('timer-settled')",
    /timer-settled/,
  );
  const callbackError = await run(
    "setTimeout(() => { throw new Error('timer-marker') }, 0); await new Promise(r => setTimeout(r, 15)); nodeRepl.write('cell-finished')",
  );
  assert.equal(callbackError.isError, true);
  assert.match(text(callbackError), /background error.*timer-marker/);
  assert.match(text(callbackError), /cell-finished/);
  await ok(
    "var timerThenable = false; setTimeout(() => ({ then(resolve) { timerThenable = true; resolve() } }), 0); await new Promise(r => setTimeout(r, 15)); timerThenable",
    /^true$/,
  );
  for (const code of [
    "Promise.reject(new Error('detached-marker')); 'cell-finished'",
    "Promise.resolve().then(() => { throw new Error('detached-marker') }); 'cell-finished'",
    "setTimeout(() => ({ then(_resolve, reject) { reject(new Error('detached-marker')) } }), 0); await new Promise(r => setTimeout(r, 15)); 'cell-finished'",
  ]) {
    const result = await run(code);
    assert.equal(result.isError, true);
    assert.match(text(result), /background error.*detached-marker/);
    assert.match(text(result), /cell-finished/);
  }
  await ok(
    "var caughtLater = Promise.reject(new Error('handled-marker')); queueMicrotask(() => caughtLater.catch(() => {})); 'handled'",
    /^handled$/,
  );
  const pending = await run(
    "var lateResolver; new Promise(r => lateResolver = r).then(() => nodeRepl.write('forbidden-late-output')); 'pending-cell'",
  );
  assert.equal(pending.isError, true);
  assert.match(text(pending), /background_work_refused/);
  assert.doesNotMatch(text(pending), /forbidden-late-output/);
  await ok("typeof lateResolver", /^undefined$/);
  await ok(
    "var savedMapClear = Map.prototype.clear; Map.prototype.clear = () => {}; setTimeout(() => nodeRepl.write('forbidden-stale-timer'), 0); 'timer-scheduled'",
    /^timer-scheduled$/,
  );
  await ok(
    "Map.prototype.clear = savedMapClear; await new Promise(r => setTimeout(r, 0)); 'timer-cleanup-held'",
    /^timer-cleanup-held$/,
  );
  await ok(
    "var savedThen = Promise.prototype.then; var savedCatch = Promise.prototype.catch; try { Promise.prototype.then = Promise.prototype.catch = () => { throw new Error('private-promise-hijacked') }; queueMicrotask(() => nodeRepl.write('private-microtask-held')); await new Promise(r => setTimeout(r, 0)); } finally { Promise.prototype.then = savedThen; Promise.prototype.catch = savedCatch; }",
    /^private-microtask-held$/,
  );
  await ok(
    "var savedSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species); try { Object.defineProperty(Promise, Symbol.species, { get() { throw new Error('private-species-hijacked') }, configurable: true }); queueMicrotask(() => nodeRepl.write('private-species-held')); await new Promise(r => setTimeout(r, 0)); } finally { Object.defineProperty(Promise, Symbol.species, savedSpecies); }",
    /^private-species-held$/,
  );
  await ok(
    "var savedKeys = Object.keys; var savedDescriptor = Object.getOwnPropertyDescriptor; try { Object.keys = Object.getOwnPropertyDescriptor = () => { throw new Error('private-inspection-hijacked') }; nodeRepl.write({ safe: 3 }); } finally { Object.keys = savedKeys; Object.getOwnPropertyDescriptor = savedDescriptor; }",
    /^\{ safe: 3 \}$/,
  );
  await ok(
    "var savedSlice = String.prototype.slice; var savedTest = RegExp.prototype.test; var savedExec = RegExp.prototype.exec; var savedSetHas = Set.prototype.has; String.prototype.slice = RegExp.prototype.test = RegExp.prototype.exec = Set.prototype.has = () => { throw new Error('private-scanner-hijacked') }; 'primordials-changed'",
    /^primordials-changed$/,
  );
  await ok(
    "String.prototype.slice = savedSlice; RegExp.prototype.test = savedTest; RegExp.prototype.exec = savedExec; Set.prototype.has = savedSetHas; const scannerRecovered = 17; scannerRecovered",
    /^17$/,
  );
  await ok(
    "var timerReceiver; await new Promise(r => setTimeout(function () { 'use strict'; timerReceiver = this; r(); }, 0)); typeof timerReceiver",
    /^undefined$/,
  );
  await ok(
    "Object.defineProperty(Object.prototype, 'value', { get() { throw new Error('private-descriptor-marker') }, configurable: true }); try { nodeRepl.write({ get field() { throw new Error('private-getter-marker') } }); } finally { delete Object.prototype.value; }",
    /^\{ field: \[Getter\] \}$/,
  );
  await ok(
    "var inspectedFunction = () => {}; Object.defineProperty(inspectedFunction, 'toString', { get() { throw new Error('private-function-coercion') } }); nodeRepl.write(inspectedFunction)",
    /^\[Function\]$/,
  );
  await ok(
    "console.log('log', 1); console.table([{ a: 2 }]); nodeRepl.write({ nested: { ok: true } })",
    /nested:.*ok: true/,
  );
  for (const code of [
    "throw new Error('sync-marker')",
    "await Promise.reject(new Error('async-marker'))",
    "throw 'plain-string'",
    "function incomplete() {",
  ]) {
    const started = Date.now();
    const result = await run(code);
    assert.equal(result.isError, true);
    assert.match(text(result), /javascript_exception/);
    assert.doesNotMatch(text(result), /timed out/);
    assert.ok(Date.now() - started < 2500, "ordinary exception is prompt");
    await ok("nodeRepl.write('alive')", /alive/);
  }
  await ok(
    "nodeRepl.write('x'.repeat(100000)); nodeRepl.write('y'.repeat(100000));",
    /output truncated/,
  );
  const bounded = await run("console.log('😀'.repeat(20000))");
  assert.ok(
    Buffer.byteLength(text(bounded)) < 25000,
    "aggregate output has a byte cap",
  );
  assert.ok(
    !text(bounded).includes("�"),
    "UTF-8 truncation ends on a character boundary",
  );
  const unsupported = await run("await cua.getApp('TextEdit')");
  assert.equal(unsupported.isError, true);
  assert.match(text(unsupported), /unsupported_api/);
  await ok(
    "[typeof process, typeof require, typeof Bun, typeof Buffer].join(',')",
    /^undefined,undefined,undefined,undefined$/,
  );
  await ok("typeof FinalizationRegistry", /^undefined$/);
  const blocking = await run(
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)",
    100,
  );
  assert.equal(blocking.isError, true);
  assert.match(text(blocking), /javascript_exception/);
  assert.doesNotMatch(text(blocking), /timed out/);
  const image = await run(
    "await nodeRepl.emitImage('data:image/png;base64,private-image-marker')",
  );
  assert.equal(image.isError, true);
  assert.match(text(image), /unsupported_api/);
  assert.doesNotMatch(text(image), /private-image-marker/);
  assert.ok(image.content.every((item) => item.type === "text"));
  await ok(
    "var cyclic = { number: NaN, big: 3n }; cyclic.self = cyclic; nodeRepl.write(cyclic)",
    /number: NaN, big: 3, self: \[Circular\]/,
  );
  for (const code of [
    "await cua.call('private-method-marker', { value: NaN })",
    "await cua.call('private-method-marker', { value: Infinity })",
    "await cua.call('private-method-marker', { value: 3n })",
    "await cua.call('private-method-marker', cyclic)",
    "await cua.call('private-method-marker', { get value() { throw new Error('private-getter-marker') } })",
    "var savedStringify = JSON.stringify; try { JSON.stringify = () => '{}'; await cua.call('private-method-marker', { value: NaN }); } finally { JSON.stringify = savedStringify; }",
    "await cua.call('private-method-marker', { toJSON() { return {} }, value: NaN })",
    "await cua.call('private-method-marker', new Date())",
    "await cua.call('private-method-marker', [, 1])",
    "await cua.call('private-method-marker', { [Symbol('private-symbol-marker')]: 1 })",
    "await cua.call('m'.repeat(257), {})",
    "await cua.call('😀'.repeat(100), {})",
    "var deepArgs = {}; var deepCursor = deepArgs; for (var level = 0; level < 70; level++) { deepCursor.next = {}; deepCursor = deepCursor.next; } await cua.call('private-method-marker', deepArgs)",
    "await cua.call('private-method-marker', { value: 'x'.repeat(1024 * 1024) })",
  ]) {
    const result = await run(code);
    assert.equal(result.isError, true);
    assert.match(text(result), /invalid_input/);
    assert.doesNotMatch(text(result), /private-method-marker/);
    assert.doesNotMatch(text(result), /private-getter-marker/);
  }
  const validArguments = await run(
    "await cua.call('valid-json', { values: [1, true, null, { text: '😀' }], empty: Object.create(null) })",
  );
  assert.equal(validArguments.isError, true);
  assert.match(text(validArguments), /unsupported_api/);
  assert.doesNotMatch(text(validArguments), /invalid_input/);
  const boundaryArguments = await run(
    "await cua.call('valid-json', { value: 'x'.repeat(1024 * 1024 - 12) })",
  );
  assert.equal(boundaryArguments.isError, true);
  assert.match(text(boundaryArguments), /unsupported_api/);
  assert.doesNotMatch(text(boundaryArguments), /invalid_input/);
  for (const code of [
    "new ArrayBuffer(80 * 1024 * 1024)",
    "function recurse() { return recurse() }; recurse()",
  ]) {
    const result = await run(code);
    assert.equal(result.isError, true);
    assert.match(text(result), /javascript_exception|runtime_failure/);
    await ok("'limit-recovered'", /^limit-recovered$/);
  }
  await ok(
    "var connectionMarker = 'main-only'; connectionMarker",
    /^main-only$/,
  );
  const peer = await connect("peer");
  other = peer.client;
  const isolated = await other.callTool({
    name: "mcu_rust_js",
    arguments: { code: "typeof connectionMarker" },
  });
  assert.equal(
    text(isolated),
    "undefined",
    "MCP connections do not share bindings",
  );
  const closing = other
    .callTool({
      name: "mcu_rust_js",
      arguments: { code: "while (true) {}", timeout_ms: 5000 },
    })
    .then(
      (result) => ({ result }),
      (error) => ({ error: String(error) }),
    );
  await waitStarts(2, peer.tracePath);
  const pid = peer.transport.pid;
  const closeStarted = Date.now();
  await other.close();
  other = undefined;
  evidence.push({
    disconnected: await closing,
    pid,
    closeMs: Date.now() - closeStarted,
  });
  assert.ok(
    Date.now() - closeStarted < 1500,
    "disconnect stops a CPU cell before forced transport teardown",
  );
  assert.ok(pid, "server process id is available");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

  // A failed cell's timers cannot mutate the next cell, even when that cell yields to a timer.
  await run(
    "setTimeout(() => { globalThis.leaked = true }, 0); throw new Error('clear-timers')",
  );
  await ok(
    "await new Promise(r => setTimeout(r, 10)); typeof leaked",
    /^undefined$/,
  );
  const spin = await run("while (true) {}", 80);
  assert.equal(spin.isError, true);
  assert.match(text(spin), /timeout:.*timed out/);
  await ok("typeof number", /^undefined$/);

  for (const mode of ["reset", "timeout", "cancel"] as const) {
    const before = await starts();
    const controller = new AbortController();
    const active = client
      .callTool(
        {
          name: "mcu_rust_js",
          arguments: {
            code: "await new Promise(() => {}); throw new Error('active-forbidden')",
            timeout_ms: mode === "timeout" ? 1000 : 5000,
          },
        },
        { signal: controller.signal },
      )
      .then(
        (result) => ({ result }),
        (error) => ({ error: String(error) }),
      );
    await waitStarts(before + 1);
    const queued = run("throw new Error('queued-forbidden')", 5000);
    await waitStarts(before + 2);
    if (mode === "reset")
      await client.callTool({ name: "mcu_rust_js_reset", arguments: {} });
    if (mode === "cancel") controller.abort();
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    evidence.push({ mode, activeResult, queuedResult });
    assert.equal(queuedResult.isError, true);
    assert.match(text(queuedResult), /generation_invalidated/);
    assert.doesNotMatch(text(queuedResult), /queued-forbidden/);
    if ("result" in activeResult) {
      assert.equal(activeResult.result.isError, true);
      assert.doesNotMatch(text(activeResult.result), /active-forbidden/);
    }
    await ok("nodeRepl.write('fresh-cell')", /fresh-cell/);
  }

  // A cancelled queued request does not run later and does not discard the active cell.
  const before = await starts();
  const active = run(
    "await new Promise(r => setTimeout(r, 1000)); 'active-finished'",
    5000,
  );
  await waitStarts(before + 1);
  const controller = new AbortController();
  const queued = client
    .callTool(
      {
        name: "mcu_rust_js",
        arguments: { code: "globalThis.forbiddenQueued = true" },
      },
      { signal: controller.signal },
    )
    .then(
      (result) => ({ result }),
      (error) => ({ error: String(error) }),
    );
  await waitStarts(before + 2);
  controller.abort();
  const finished = await active;
  assert.notEqual(finished.isError, true, text(finished));
  evidence.push({ cancelledQueued: await queued });
  await ok("typeof forbiddenQueued", /^undefined$/);
  const invalid = await run("x".repeat(262145));
  assert.equal(invalid.isError, true);
  assert.match(text(invalid), /invalid_input/);
  const traceText = await readFile(trace, "utf8");
  assert.doesNotMatch(
    traceText,
    /private-(?:method|image|getter|symbol)-marker|lateResolver/,
  );
  outcome = "passed";
} catch (error) {
  failure = String(error);
  throw error;
} finally {
  await other?.close().catch(() => {});
  await client.close().catch(() => {});
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify({ outcome, failure, binary, evidence, stderr: stderr(), trace }, null, 2)}\n`,
  );
  console.log(JSON.stringify({ suite: "rust-js", outcome, artifact }));
}
