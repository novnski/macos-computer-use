// Real Rust MCP process; failure inventory lives in consolidation-plan.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tinyPng } from "./image-fixture.js";
import { createJsConnection, resultText } from "./rust-js-connection.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("rust-js-images is VM-only");
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-js-images-${Date.now()}`);
await mkdir(artifact, { recursive: true, mode: 0o700 });
const connection = createJsConnection(
  "images",
  resolve(root, "dist/mcu-server"),
  resolve(artifact, "trace.jsonl"),
);
const png = tinyPng();
const pngPath = resolve(artifact, "fixture.png");
await writeFile(pngPath, png);
const digest = createHash("sha256").update(png).digest("hex");
const evidence: unknown[] = [];
let failure: string | undefined;
async function cell(code: string, expectedImages: number, error?: RegExp) {
  const result = await connection.client.callTool({
    name: "mcu_rust_js",
    arguments: { code, timeout_ms: 10000 },
  });
  assert.equal(result.isError === true, !!error, resultText(result));
  if (error) assert.match(resultText(result), error);
  const images = result.content.filter((item) => item.type === "image");
  assert.equal(images.length, expectedImages);
  for (const image of images) {
    assert.equal(image.mimeType, "image/png");
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(image.data, "base64"))
        .digest("hex"),
      digest,
    );
  }
  evidence.push({
    code: code.slice(0, 200),
    images: images.length,
    error: !!error,
    text: resultText(result),
  });
  return result;
}
try {
  await connection.client.connect(connection.transport);
  await cell(
    `var png = new Uint8Array(${JSON.stringify([...png])}); await nodeRepl.emitImage(png);`,
    1,
  );
  await cell(
    "var padded=new Uint8Array(png.length+8); padded.set(png,4); await nodeRepl.emitImage(padded.subarray(4,4+png.length));",
    1,
  );
  await cell("await nodeRepl.emitImage(png.buffer)", 1);
  await cell("await nodeRepl.emitImage({bytes:png,mimeType:'image/png'})", 1);
  await cell(
    `await nodeRepl.emitImage('data:image/png;base64,${png.toString("base64")}')`,
    1,
  );
  const completion = await cell("png", 0);
  assert.match(resultText(completion), /Binary view: \d+ bytes/);
  await cell(
    "nodeRepl.write('before'); await nodeRepl.emitImage(png); nodeRepl.write('after');",
    1,
  );
  await cell(
    "await nodeRepl.emitImage(new Uint8Array([137,80,78,71]))",
    0,
    /invalid_image/,
  );
  await cell(
    "var broken=png.slice(); broken[broken.length-1]^=1; await nodeRepl.emitImage(broken)",
    0,
    /invalid_image/,
  );
  await cell("await nodeRepl.emitImage({bytes:png,mimeType:'image/jpeg'})", 1);
  await cell(
    `await nodeRepl.emitImage(require('fs').readFileSync(${JSON.stringify(pngPath)}))`,
    1,
  );
  await cell(
    `await nodeRepl.emitImage(require('url').pathToFileURL(${JSON.stringify(pngPath)}).href)`,
    1,
  );
  await cell("nodeRepl.emitImage(Promise.resolve(png)); 'issued-image'", 1);
  const deferred = await cell(
    "nodeRepl.emitImage(new Promise(r=>setTimeout(()=>r(png),20))); 'deferred-issued-image'",
    1,
  );
  assert.doesNotMatch(
    resultText(deferred),
    /deferred-issued-image/,
    "issued images settle before the evaluator decides whether to print a completion value",
  );
  await cell(
    "nodeRepl.emitImage(new Promise(r=>setTimeout(()=>r(png),20))); throw new Error('after-deferred-image')",
    1,
    /after-deferred-image/,
  );
  await cell(
    "try { await nodeRepl.emitImage(Promise.resolve(Buffer.from('not image'))); } catch {} 'caught-image-error'",
    0,
  );
  await cell(
    "nodeRepl.emitImage(Promise.resolve(png)); throw new Error('after-issued-image')",
    1,
    /after-issued-image/,
  );
  await cell(
    "nodeRepl.emitImage(Promise.resolve(Buffer.from('not image'))); void 0",
    0,
    /invalid_image/,
  );
  const jpegPath = resolve(artifact, "fixture.jpg");
  execFileSync(
    "/usr/bin/sips",
    ["-s", "format", "jpeg", pngPath, "--out", jpegPath],
    { stdio: "pipe" },
  );
  const formats = [
    {
      mime: "image/gif",
      data: Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=",
        "base64",
      ),
    },
    {
      mime: "image/webp",
      data: Buffer.from(
        "UklGRjgAAABXRUJQVlA4ICwAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8Por/zNExzH7V//lKvBY3N8AAA==",
        "base64",
      ),
    },
    { mime: "image/jpeg", data: await readFile(jpegPath) },
  ];
  for (const format of formats) {
    const result = await connection.client.callTool({
      name: "mcu_rust_js",
      arguments: {
        code: `await nodeRepl.emitImage({bytes:Buffer.from('${format.data.toString("base64")}','base64'),mimeType:'image/png'})`,
      },
    });
    assert.notEqual(result.isError, true, resultText(result));
    const images = result.content.filter((item) => item.type === "image");
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, format.mime);
    assert.deepEqual(Buffer.from(images[0].data, "base64"), format.data);
    evidence.push({
      format: format.mime,
      bytes: format.data.length,
      sha256: createHash("sha256").update(format.data).digest("hex"),
    });
  }
  await cell(
    "await nodeRepl.emitImage({get bytes(){throw new Error('getter-must-not-run')}})",
    0,
    /image object requires/,
  );
  await cell(
    "var iterator=Array.prototype[Symbol.iterator]; try { Array.prototype[Symbol.iterator]=function*(){}; await nodeRepl.emitImage({bytes:png,redact:true}); } finally { Array.prototype[Symbol.iterator]=iterator; }",
    0,
    /unsupported image option/,
  );
  await cell(
    "await nodeRepl.emitImage(new Uint8Array(16*1024*1024+1))",
    0,
    /invalid_image/,
  );
  await cell(
    "for(var i=0;i<5;i++) await nodeRepl.emitImage(png)",
    4,
    /output_limit/,
  );
  await cell("setTimeout(()=>nodeRepl.emitImage(png),10000); 'scheduled'", 0);
  await cell("await new Promise(r=>setTimeout(r,20)); 'no-late-image'", 0);
  await connection.client.callTool({
    name: "mcu_rust_js_reset",
    arguments: {},
  });
  const reset = await cell("typeof png", 0);
  assert.equal(resultText(reset), "undefined");
  await writeFile(resolve(artifact, "fixture.png"), png);
} catch (error) {
  failure = String(error);
  throw error;
} finally {
  await connection.client.close().catch(() => {});
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify({ ok: !failure, failure, digest, evidence }, null, 2),
  );
  await writeFile(resolve(artifact, "stderr.log"), connection.stderr());
}
