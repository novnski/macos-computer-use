// Native bridge failure inventory: consolidation-plan.md. This extends the existing real
// app-hosted engine/fixture E2E; no mock engine and no independent permission identity.
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import { resultText } from "./rust-js-connection.js";

export async function verifyJsNativeReads(
  client: Client,
  app: string,
  pid: number,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "guest-only");
  const evidence: unknown[] = [];
  async function cell(code: string, refusal?: RegExp) {
    const result = await client.callTool({
      name: "mcu_rust_js",
      arguments: { code, timeout_ms: 10000 },
    });
    const text = resultText(result);
    assert.equal(result.isError === true, !!refusal, text);
    if (refusal) assert.match(text, refusal);
    evidence.push({ code, result });
    return text;
  }
  const apps = JSON.parse(
    await cell(`
    var nativeApps = await cua.listApps({emit:false});
    nodeRepl.write(JSON.stringify({found:nativeApps.some(a=>a.id===${JSON.stringify(app)}),
      valid:nativeApps.every(a=>typeof a.id==='string' && typeof a.displayName==='string' && typeof a.isRunning==='boolean')}));
  `),
  );
  assert.deepEqual(apps, { found: true, valid: true });
  const state = JSON.parse(
    await cell(`
    var nativeState = await cua.getState({emit:false});
    nodeRepl.write(JSON.stringify({reads:nativeState.capabilities.nativeReads,
      actions:nativeState.capabilities.nativeActions,browser:nativeState.capabilities.browser,
      playwright:nativeState.capabilities.playwright,
      runningOnly:nativeState.apps.every(a=>a.isRunning===true)}));
  `),
  );
  assert.deepEqual(state, {
    reads: true,
    actions: true,
    browser: true,
    playwright: false,
    runningOnly: true,
  });
  const observed = JSON.parse(
    await cell(`
    var nativeObservation = await cua.call('native.observe', {app:${JSON.stringify(app)},limit:20,max_depth:8});
    nodeRepl.write(JSON.stringify({id:nativeObservation.observationId,pid:nativeObservation.app.pid,
      count:nativeObservation.elements.length}));
  `),
  );
  assert.equal(observed.pid, pid);
  assert.equal(typeof observed.id, "string");
  assert(observed.count > 0 && observed.count <= 20);
  for (const code of [
    "await cua.listApps({includeBackground:'yes'})",
    "await cua.getState({unknown:true})",
    "await cua.call('native.observe',{app:'frontmost',limit:0})",
    "await cua.call('native.observe',{app:'frontmost',max_depth:33})",
    "await cua.call('native.observe',{app:'frontmost',session_id:'foreign'})",
  ])
    await cell(code, /invalid_input/);
  await cell(
    "await cua.call('native.turnEnded',{session_id:'foreign'})",
    /unsupported_api/,
  );
  await cell("await cua.call('browser.future',{})", /unsupported_api/);
  return { observed, evidence };
}
