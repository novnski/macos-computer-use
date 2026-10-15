import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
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
      code: 'var png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE+0AAAAASUVORK5CYII=", "base64")); await nodeRepl.emitImage(png);',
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
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE+0AAAAASUVORK5CYII=";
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
