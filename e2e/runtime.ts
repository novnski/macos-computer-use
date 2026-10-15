import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/runtime-${Date.now()}`);
await mkdir(directory, { recursive: true });
const client = new Client({ name: "runtime-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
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
  outcome = "passed";
} finally {
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, results }, null, 2),
  );
  await client.close();
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
