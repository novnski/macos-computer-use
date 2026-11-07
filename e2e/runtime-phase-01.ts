import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function phase1(suiteContext: {
  client: typeof import("./runtime.js").client;
  results: typeof import("./runtime.js").results;
  directory: typeof import("./runtime.js").directory;
  root: typeof import("./runtime.js").root;
}) {
  const { client, results, directory, root } = suiteContext;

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
  // The parser may use QuickJS or V8 wording; syntax classification and recovery are required.
  const incomplete = await run("function f() {");
  assert.equal(incomplete.result.isError, true, "incomplete input is an error");
  assert.match(
    incomplete.text,
    /\bSyntaxError\b/,
    "incomplete input reports a syntax error",
  );
  const afterSyntax = await run('nodeRepl.write("syntax-recovered")');
  assert.notEqual(afterSyntax.result.isError, true);
  assert.match(
    afterSyntax.text,
    /syntax-recovered/,
    "syntax error leaves the session usable",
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
  // Rust clears outstanding timers before returning; no callback may inherit a later cell.
  const leftover = resolve(directory, "leftover.txt");
  const returned = await run(
    `setTimeout(async () => { try { await cua.listApps({ emit: false }); require("fs").writeFileSync(${JSON.stringify(leftover)}, "acted") } catch (error) { require("fs").writeFileSync(${JSON.stringify(leftover)}, String(error.message)) } }, 200); nodeRepl.write("returned")`,
  );
  assert.notEqual(returned.result.isError, true, returned.text);
  assert.match(returned.text, /returned/);
  await new Promise((r) => setTimeout(r, 700));
  await assert.rejects(
    readFile(leftover, "utf8"),
    { code: "ENOENT" },
    "a returned cell cancels its remaining timers without a callback effect",
  );
  // Image bytes must form a complete image, not just a recognised signature.
  const jpeg = resolve(directory, "sips.jpg");
  // A fresh checkout has no legacy extension icon, and sips exits 0 for a missing input.
  const sipsSource = resolve(directory, "sips-source.png");
  await Bun.write(sipsSource, Buffer.from(png, "base64"));
  const sips = Bun.spawnSync([
    "sips",
    "-s",
    "format",
    "jpeg",
    sipsSource,
    "--out",
    jpeg,
  ]);
  assert.equal(sips.exitCode, 0, "sips writes a JPEG sample");
  assert.ok(await Bun.file(jpeg).exists(), "sips really wrote the JPEG");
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
  return { run, png, jpeg, gif1, rejected } as const;
}
