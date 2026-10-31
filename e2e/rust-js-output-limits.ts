// Real MCP assertions shared by the VM-only Rust JavaScript suite.
import assert from "node:assert/strict";
import { type ToolResult, resultText as text } from "./rust-js-connection";
export async function verifyJsOutputLimits(
  run: (code: string, timeout_ms?: number) => Promise<ToolResult>,
) {
  // Failure inventory: marker bytes exceed the cap, original byte count is lost before Rust,
  // UTF-8 is split, exact-size output is needlessly cut, or flooding hides error warnings.
  const textBytes = (result: ToolResult) =>
    result.content
      .filter((item) => item.type === "text")
      .reduce(
        (sum, item) => sum + Buffer.byteLength((item as { text: string }).text),
        0,
      );
  const asciiBounded = await run("nodeRepl.write('x'.repeat(70000))");
  assert.notEqual(asciiBounded.isError, true, text(asciiBounded));
  assert.match(
    text(asciiBounded),
    /\[output truncated: 70,000 bytes of text, the first 24,576 shown/,
  );
  assert.ok(
    textBytes(asciiBounded) <= 24 * 1024,
    "marker is counted inside the real MCP text budget",
  );
  const exactBoundary = await run("nodeRepl.write('x'.repeat(24576))");
  assert.equal(textBytes(exactBoundary), 24 * 1024);
  assert.doesNotMatch(text(exactBoundary), /output truncated/);
  const bounded = await run("console.log('😀'.repeat(20000))");
  assert.ok(
    textBytes(bounded) <= 24 * 1024,
    "UTF-8 output and marker share the aggregate byte cap",
  );
  assert.ok(
    !text(bounded).includes("�"),
    "UTF-8 truncation ends on a character boundary",
  );
  const warningBounded = await run(
    "nodeRepl.write('x'.repeat(70000));Promise.reject(new Error('output-cap-warning'));void 0",
  );
  assert.equal(warningBounded.isError, true);
  assert.match(text(warningBounded), /output-cap-warning/);
  assert.ok(
    textBytes(warningBounded) <= 24 * 1024,
    "error warnings survive inside the real MCP text budget",
  );
}
