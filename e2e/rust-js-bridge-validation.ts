// Real MCP bridge serialization/privacy scenarios, run in the entry suite's live session.
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import { resultText as text } from "./rust-js-connection.js";

type Run = (
  code: string,
  timeoutMs?: number,
) => Promise<Awaited<ReturnType<Client["callTool"]>>>;
type Ok = (code: string, expected: RegExp) => Promise<void>;
export async function verifyJsBridgeValidation(run: Run, ok: Ok) {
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
}
