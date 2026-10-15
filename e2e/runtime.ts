import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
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
  outcome = "passed";
} finally {
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, results }, null, 2),
  );
  await client.close();
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
