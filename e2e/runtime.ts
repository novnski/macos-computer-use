import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import { buildFixture, startFixture } from "./native-fixture.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/runtime-${Date.now()}`);
await mkdir(directory, { recursive: true });
// cua calls reach the worker: the staged test worker on this run's private socket, never the
// user's own worker (the servers otherwise inherit only the SDK's default environment).
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;
const client = new Client({ name: "runtime-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env,
  }),
);
const results: unknown[] = [];
let outcome = "failed";
try {
  for (const code of [
    'throw new Error("sync-marker")',
    'await Promise.reject(new Error("async-marker"))',
    "const = ;",
  ]) {
    const start = Date.now();
    const result = await client.callTool({
      name: "js",
      arguments: { code, timeout_ms: 3000 },
    });
    results.push({ code, ms: Date.now() - start, result });
    assert.equal(result.isError, true);
    assert.ok(
      !JSON.stringify(result).includes("timed out"),
      "An ordinary exception must not become a timeout",
    );
    assert.ok(Date.now() - start < 2500);
    const next = await client.callTool({
      name: "js",
      arguments: { code: 'nodeRepl.write("alive")' },
    });
    assert.ok(JSON.stringify(next).includes("alive"));
  }
  const image = await client.callTool({
    name: "js",
    arguments: {
      code: 'var png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSX79HwAEkwJyez9mOgAAAABJRU5ErkJggg==", "base64")); await nodeRepl.emitImage(png);',
    },
  });
  results.push({ image });
  assert.ok(
    image.content.some(
      (item) => item.type === "image" && item.mimeType === "image/png",
    ),
  );
  const timeout = await client.callTool({
    name: "js",
    arguments: { code: "while(true) {}", timeout_ms: 200 },
  });
  results.push({ timeout });
  assert.equal(timeout.isError, true);
  assert.ok(JSON.stringify(timeout).includes("timed out"));
  const recovered = await client.callTool({
    name: "js",
    arguments: { code: 'nodeRepl.write("recovered")' },
  });
  assert.ok(JSON.stringify(recovered).includes("recovered"));
  // Failure cases: a schema-valid timeout that overflows Node's timer kills the runtime at once;
  // js_reset leaves an earlier cell's timer acting; errors lose their message; console methods are
  // missing; emitImage relabels or accepts non-image bytes; the REPL runs a different Node.
  const run = async (code: string, timeout_ms?: number) => {
    const result = await client.callTool({
      name: "js",
      arguments: timeout_ms ? { code, timeout_ms } : { code },
    });
    const text = result.content
      .filter((item) => item.type === "text")
      .map((item) => (item as { text: string }).text)
      .join("\n");
    results.push({ code: code.slice(0, 80), text: text.slice(0, 200) });
    return { result, text };
  };
  const slept = await run(
    "await new Promise(r => setTimeout(r, 200)); nodeRepl.write('slept')",
    3_000_000_000,
  );
  assert.ok(
    slept.text.includes("slept"),
    "huge timeout_ms does not kill the cell",
  );
  const tick = resolve(directory, "tick.txt");
  await writeFile(tick, "");
  await run(
    `globalThis.timer = setInterval(() => require('fs').appendFileSync(${JSON.stringify(tick)}, 'x'), 50); nodeRepl.write('started')`,
  );
  await new Promise((r) => setTimeout(r, 300));
  await client.callTool({ name: "js_reset", arguments: {} });
  const sizeAfterReset = (await stat(tick)).size;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(
    (await stat(tick)).size,
    sizeAfterReset,
    "js_reset stops timers started by earlier cells",
  );
  assert.ok(
    (await run("function f() {")).text.includes("Unexpected end of input"),
    "incomplete input reports the syntax error",
  );
  assert.ok(
    (await run("throw 'plain-string'")).text.includes("plain-string"),
    "a thrown string is reported",
  );
  assert.ok(
    (await run("console.table([{ a: 1 }])")).text.includes("a"),
    "console.table works",
  );
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSX79HwAEkwJyez9mOgAAAABJRU5ErkJggg==";
  const fromBuffer = await run(
    `var b = Buffer.from('${png}','base64'); await nodeRepl.emitImage({ bytes: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), mimeType: 'image/jpeg' })`,
  );
  assert.ok(
    fromBuffer.result.content.some(
      (item) => item.type === "image" && item.mimeType === "image/png",
    ),
    "ArrayBuffer accepted; MIME type follows the bytes",
  );
  const notImage = await run(
    `await nodeRepl.emitImage('file://${resolve(root, "package.json")}')`,
  );
  assert.ok(
    notImage.result.isError &&
      !notImage.result.content.some((item) => item.type === "image"),
    "non-image bytes are rejected",
  );
  // An error thrown by a cell's timer must not return the cell while its own code keeps running:
  // the response comes after the cell's last effect (here a file write).
  const marker = resolve(directory, "late-write.txt");
  const timed = await run(
    `setTimeout(() => { throw new Error("timer-failure") }, 20); await new Promise(r => setTimeout(r, 350)); require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); nodeRepl.write("cell continued")`,
  );
  const respondedAt = Date.now();
  const writtenAt = (await stat(marker)).mtimeMs;
  assert.ok(
    timed.result.isError &&
      timed.text.includes("[background error] Error: timer-failure") &&
      timed.text.includes("cell continued"),
    "timer error reported as a background error of the cell",
  );
  assert.ok(
    writtenAt <= respondedAt,
    "no side effect after the cell's response",
  );
  // Work a returned cell left running may not act on apps or tabs.
  const leftover = resolve(directory, "leftover.txt");
  await run(
    `setTimeout(async () => { try { await cua.listApps({ emit: false }); require("fs").writeFileSync(${JSON.stringify(leftover)}, "acted") } catch (error) { require("fs").writeFileSync(${JSON.stringify(leftover)}, String(error.message)) } }, 200); nodeRepl.write("returned")`,
  );
  await new Promise((r) => setTimeout(r, 700));
  assert.match(
    await readFile(leftover, "utf8"),
    /background_work_refused/,
    "a returned cell's timer cannot act",
  );
  // Image bytes must form a complete image, not just a recognised signature.
  const jpeg = resolve(directory, "sips.jpg");
  const sips = Bun.spawnSync([
    "sips",
    "-s",
    "format",
    "jpeg",
    resolve(root, "dist/extension/icon128.png"),
    "--out",
    jpeg,
  ]);
  assert.equal(sips.exitCode, 0, "sips writes a JPEG sample");
  const validPng = Buffer.from(png, "base64");
  const corrupt = Buffer.from(validPng);
  corrupt[corrupt.length - 20] ^= 0xff;
  const gif1 = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=";
  const rejected: [string, string][] = [
    ["png-signature", "Buffer.from([137,80,78,71,13,10,26,10])"],
    [
      "png-truncated",
      `Buffer.from('${validPng.subarray(0, 40).toString("base64")}','base64')`,
    ],
    ["png-checksum", `Buffer.from('${corrupt.toString("base64")}','base64')`],
    [
      "gif-header",
      "Buffer.from('GIF89a\\x01\\x00\\x01\\x00\\x00\\x00\\x00','latin1')",
    ],
    [
      "jpeg-header",
      "Buffer.from([0xff,0xd8,0xff,0xe0,0,16,74,70,73,70,0,1,1,0,0,1,0,1,0,0])",
    ],
    ["webp-header", "Buffer.from('RIFF\\x24\\x00\\x00\\x00WEBPVP8 ','latin1')"],
    // Complete containers without the structure a decoder needs (found by independent review):
    // a frame header without components and an empty scan header; an image without a color
    // table, a valid code size or data; an extended WebP whose only frame is empty.
    ["jpeg-structure", "Buffer.from('/9j/wAAICAABAAEB/9oAAgD/2Q==','base64')"],
    [
      "gif-structure",
      "Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAAAADs=','base64')",
    ],
    [
      "webp-structure",
      "Buffer.from('UklGRh4AAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5NRgAAAAA=','base64')",
    ],
  ];
  for (const [name, bytes] of rejected) {
    const result = await run(`await nodeRepl.emitImage(${bytes})`);
    assert.ok(
      result.result.isError &&
        !result.result.content.some((item) => item.type === "image"),
      `malformed image rejected: ${name}`,
    );
  }
  const accepted = [
    `Buffer.from('${png}','base64')`,
    `Buffer.from('${gif1}','base64')`,
    `require("fs").readFileSync(${JSON.stringify(resolve(root, "dist/extension/icon128.png"))})`,
    // A 2x2 lossy WebP and a JPEG written by macOS's own encoder.
    "Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8Por/zNExzH7V//lKvBY3N8AAA==','base64')",
    `require("fs").readFileSync(${JSON.stringify(jpeg)})`,
  ];
  for (const bytes of accepted) {
    const result = await run(`await nodeRepl.emitImage(${bytes})`);
    assert.ok(
      !result.result.isError &&
        result.result.content.some((item) => item.type === "image"),
      "complete image accepted",
    );
  }
  assert.ok(
    (await run("nodeRepl.write(process.execPath)")).text.length > 0,
    "runtime answers after the checks",
  );
  // A 67-byte PNG declaring 1x150,000,000 pixels needs 300 MB decoded: refused from its header
  // arithmetic, without allocating per row, in a runtime whose heap is capped at 64 MiB.
  const capped = new Client({ name: "runtime-e2e-capped", version: "1" });
  await capped.connect(
    new StdioClientTransport({
      command: "node",
      args: ["--max-old-space-size=64", resolve(root, "dist/server.js")],
      stderr: "pipe",
      env,
    }),
  );
  try {
    const cappedRun = async (code: string) => {
      const result = await capped.callTool({ name: "js", arguments: { code } });
      const text = result.content
        .filter((item) => item.type === "text")
        .map((item) => (item as { text: string }).text)
        .join("\n");
      results.push({ capped: code.slice(0, 80), text: text.slice(0, 200) });
      return { result, text };
    };
    await cappedRun('var sentinel = "kept"');
    const started = Date.now();
    const oversized = await cappedRun(
      "await nodeRepl.emitImage(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEI8NGAAQAAAACrhYD6AAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==','base64'))",
    );
    assert.ok(
      oversized.result.isError && oversized.text.includes("too large"),
      "oversized PNG is rejected by its declared size",
    );
    assert.ok(Date.now() - started < 1000, "rejection is immediate");
    assert.ok(
      (await cappedRun("nodeRepl.write(typeof sentinel)")).text.includes(
        "string",
      ),
      "the runtime survives (its state is kept)",
    );
  } finally {
    await capped.close();
  }
  // Execution lifecycle across the separated service: issued output must settle on both paths.
  const outputDrain = await run(
    `nodeRepl.emitImage(Promise.resolve(Buffer.from('${png}','base64'))); nodeRepl.write('issued image')`,
  );
  assert.ok(outputDrain.result.content.some((item) => item.type === "image"));
  const errorDrain = await run(
    `nodeRepl.emitImage(Promise.resolve(Buffer.from('${png}','base64'))); throw new Error('after-issued-image')`,
  );
  assert.ok(
    errorDrain.result.isError &&
      errorDrain.result.content.some((item) => item.type === "image"),
  );
  const ignoredImageError = await run(
    "nodeRepl.emitImage(Promise.resolve(Buffer.from('not an image'))); void 0",
  );
  assert.equal(ignoredImageError.result.isError, true);
  const named = await run(
    "nodeRepl.write('old named output','one'); nodeRepl.write('new named output','one'); nodeRepl.write(nodeRepl.cwd); nodeRepl.write(Object.isFrozen(nodeRepl))",
  );
  assert.ok(
    named.text.includes("new named output") &&
      !named.text.includes("old named output"),
  );
  assert.ok(named.text.includes("true"));
  const identities = await run(
    "nodeRepl.write(JSON.stringify({kernel:process.pid,supervisor:process.ppid}))",
  );
  const identity = JSON.parse(
    identities.text.split("\n").find((line) => line.startsWith('{"kernel":')) ??
      "null",
  ) as { kernel: number; supervisor: number };
  assert.ok(identity);
  const children = execFileSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (row): row is RegExpMatchArray =>
        Boolean(row) && Number(row?.[2]) === identity.supervisor,
    )
    .map((row) => ({ pid: Number(row[1]), command: row[3] }));
  const evaluator = children.find(
    (child) =>
      child.pid === identity.kernel && child.command.includes("repl-worker.js"),
  );
  const service = children.find((child) =>
    child.command.includes("service-worker.js"),
  );
  assert.ok(
    evaluator && service && evaluator.pid !== service.pid,
    "evaluator and computer-use service are separate supervised processes",
  );
  await client.callTool({ name: "js_reset", arguments: {} });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 20 && (alive(evaluator.pid) || alive(service.pid)); i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(
    !alive(evaluator.pid) && !alive(service.pid),
    "reset terminates both old child processes",
  );
  const fresh = await run(
    "nodeRepl.write(JSON.stringify({kernel:process.pid,supervisor:process.ppid}))",
  );
  const freshIdentity = JSON.parse(
    fresh.text.split("\n").find((line) => line.startsWith('{"kernel":')) ??
      "null",
  ) as { kernel: number; supervisor: number };
  assert.notEqual(freshIdentity.kernel, identity.kernel);
  results.push({
    serviceBoundary: {
      evaluator,
      service,
      supervisor: identity.supervisor,
      oldChildrenGone: true,
      freshIdentity,
    },
  });
  // docs/features/tool-loop.md, section 2b: top-level let, const and class declared again in a
  // later cell; strings and nested blocks are left alone; a class followed by "(" is not called.
  const declared = await run(
    'let redeclared = 1; const fixed = "a"; class Shape { size() { return 1; } }',
  );
  assert.notEqual(declared.result.isError, true, declared.text);
  const again = await run(
    'let redeclared = 2; const fixed = "b"; class Shape { size() { return 2; } }\n(nodeRepl.write(JSON.stringify([redeclared, fixed, new Shape().size()])))',
  );
  assert.ok(again.text.includes('[2,"b",2]'), again.text);
  // A return outside any function ends the cell with its value, and declarations still repeat
  // in later cells of the same session (round 2: "Illegal return statement").
  const returned = await run("return 1");
  assert.equal(
    returned.text,
    "1",
    "a top-level return gives the cell its value",
  );
  assert.notEqual(returned.result.isError, true, returned.text);
  const early = await run(
    "const r = 1; if (r === 1) { return 'first ' + r }\nreturn 'second'",
  );
  assert.equal(early.text, "'first 1'", early.text);
  const redeclared2 = await run("const r = 2; nodeRepl.write(String(r))");
  assert.equal(redeclared2.text, "2", redeclared2.text);
  // Round 2's "await is only valid in async functions" (554ef923, ddba99e4): a cell with await
  // and a return, also inside blocks, loops and callbacks.
  for (const [code, expected] of [
    [
      "let w = await Promise.resolve({ n: 4 }); return await w.observe?.() ?? w.n + 1;",
      "5",
    ],
    [
      "for (const n of [1, 2, 3]) { const x = await Promise.resolve(n); if (x === 2) return x * 10 }",
      "20",
    ],
    [
      "const all = await Promise.all([1, 2].map(async (n) => (await Promise.resolve(n)) + 1)); return all.join()",
      "'2,3'",
    ],
    ["if (true) { await Promise.resolve(); }\nreturn 6", "6"],
  ] as const) {
    const cell = await run(code);
    assert.notEqual(cell.result.isError, true, `${code}: ${cell.text}`);
    assert.equal(cell.text, expected, code);
  }
  // A cell's text is capped (section 2e): 1 MB written comes back as 24 KB and a note.
  const flood = await run('nodeRepl.write("x".repeat(1_000_000))');
  assert.ok(
    Buffer.byteLength(flood.text) < 26 * 1024,
    `${Buffer.byteLength(flood.text)} bytes`,
  );
  assert.match(
    flood.text,
    /\[output truncated: 1,000,000 bytes of text, the first 24,576 shown/,
  );
  assert.doesNotMatch(flood.text, /image or binary data/);
  // Bytes listed as numbers (5d72e772 wrote a screenshot's keys) name getPixel.
  const listed = await run(
    "nodeRepl.write(Array.from(new Uint8Array(200_000), (_, i) => i % 256).join())",
  );
  assert.match(listed.text, /image or binary data.*app\.getPixel/);
  const small = await run("nodeRepl.write('y'.repeat(20_000))");
  assert.equal(small.text.length, 20_000, "under the cap, nothing changes");
  const untouched = await run(
    'const quoted = "let x = 1; const y"; { let inner = 1; } nodeRepl.write(quoted + "|" + typeof inner)',
  );
  assert.ok(
    untouched.text.includes("let x = 1; const y|undefined"),
    untouched.text,
  );
  // Section 2c: a failed first entry point carries the error and a pointer, not the API guide;
  // the guide comes with the next cell that succeeds. Errors are not prefixed twice.
  await client.callTool({ name: "js_reset", arguments: {} });
  const failedEntry = await run(
    'var missing = await cua.getApp("No Such App 4f1c9e");',
  );
  results.push({ failedEntryBytes: failedEntry.text.length });
  assert.equal(failedEntry.result.isError, true);
  assert.ok(
    !failedEntry.text.includes("Computer Use: persistent JavaScript"),
    "the guide is withheld from a failed cell",
  );
  assert.ok(failedEntry.text.includes("withheld"), failedEntry.text);
  assert.ok(!failedEntry.text.includes("Error: Error:"), failedEntry.text);
  assert.ok(failedEntry.text.length < 1500, failedEntry.text.slice(0, 300));
  const plainCell = await run('nodeRepl.write("after-failure")');
  assert.equal(
    plainCell.text,
    "after-failure",
    "a cell without an entry point keeps its own output",
  );
  const owed = await run(
    'await cua.getState({emit:false}); nodeRepl.write("entry-point")',
  );
  assert.ok(
    owed.text.includes("Computer Use: persistent JavaScript") &&
      owed.text.includes("entry-point"),
    "the next successful entry point carries the guide",
  );
  // js element indices are macos_observe's elementIds, also as strings; a cell that fails after
  // it acted names the action and leaves the app tree out (smoke-2 95575366).
  const fixture = await startFixture(
    await buildFixture(root),
    resolve(directory, "fixture"),
  );
  try {
    const app = String(fixture.pid);
    const observed = await client.callTool({
      name: "macos_observe",
      arguments: { app },
    });
    const slider = (
      observed.structuredContent as {
        data: { elements: { elementId: string; role: string }[] };
      }
    ).data.elements.find((item) => item.role === "AXSlider");
    assert.ok(slider, "fixture slider observed");
    const byString = await run(
      `let app = await cua.getApp("${app}"); await app.setValue("${slider.elementId}", 60); nodeRepl.write("set-by-string")`,
    );
    assert.ok(
      !byString.result.isError && byString.text.includes("set-by-string"),
      byString.text.slice(0, 400),
    );
    assert.ok(
      await fixture.until((state) => Math.round(Number(state.slider)) === 60),
      "a macos_observe elementId as a string sets the slider",
    );
    const afterAction = await run(
      `let app = await cua.getApp("${app}"); await app.setValue(${slider.elementId}, 30); throw new Error("after-action-marker")`,
    );
    assert.ok(afterAction.result.isError, "the cell failed");
    assert.ok(
      afterAction.text.includes(
        `Before the error this cell sent: set value on [${slider.elementId}]`,
      ),
      afterAction.text.slice(0, 600),
    );
    assert.ok(
      !afterAction.text.includes("AXApplication"),
      "the failed result leaves the app tree out",
    );
    assert.ok(
      await fixture.until((state) => Math.round(Number(state.slider)) === 30),
      "the action before the error ran",
    );
    const badIndex = await run(
      `let app = await cua.getApp("${app}"); await app.setValue("slider", 10)`,
    );
    assert.ok(
      badIndex.result.isError &&
        badIndex.text.includes("macos_observe or macos_find elementId") &&
        !badIndex.text.includes("Before the error this cell sent"),
      badIndex.text.slice(0, 600),
    );
    await Bun.sleep(300);
    assert.equal(Math.round(Number((await fixture.state()).slider)), 30);
  } finally {
    fixture.app.kill();
  }
  outcome = "passed";
} finally {
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, results }, null, 2),
  );
  await client.close();
  await queryWorker(
    "shutdown_if_idle",
    env.MACOS_COMPUTER_USE_SOCKET_PATH,
  ).catch(() => {});
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
