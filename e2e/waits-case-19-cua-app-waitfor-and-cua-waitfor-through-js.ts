import assert from "node:assert/strict";
import { resolve } from "node:path";
export async function scenario19(suiteContext: {
  dir: typeof import("./waits.js").dir;
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  target: typeof import("./waits.js").target;
  main: typeof import("./waits.js").main;
}) {
  const { dir, command, state, target } = suiteContext;

  const path = resolve(dir, "js.txt");
  await command(state, "set_label", "Status: js", 1500);
  await command(state, "create_file", path, 2300);
  const code = `const app = await cua.getApp(${JSON.stringify(target())});
const element = await app.waitFor({kind:"element", state:"valueChanged", match:{identifier:"waits.status"}}, {timeoutMs: 8000, emit: false});
const file = await cua.waitFor({kind:"file", path:${JSON.stringify(path)}, state:"exists"}, {timeoutMs: 8000, emit: false});
let timeout;
try { await app.waitFor({kind:"element", state:"appears", match:{title:"Never shown"}}, {timeoutMs: 500, emit: false}); } catch (error) { timeout = String(error).slice(0, 120); }
nodeRepl.write(JSON.stringify({element: {matched: element.matched, trigger: element.trigger, observationId: element.observationId, value: element.conditions[0].detail.element.value, baseline: element.conditions[0].detail.baselineValue, elapsedMs: element.elapsedMs}, file: {matched: file.matched, conditions: file.matchedConditions}, timeout}));`;
  const result = await suiteContext.main.callTool(
    { name: "js", arguments: { code, timeout_ms: 30000 } },
    { timeout: 60000 },
  );
  const texts = (result.content as { type: string; text?: string }[]).map(
    (item) => item.text ?? "",
  );
  assert.equal(result.isError ?? false, false, texts.join("\n").slice(-2000));
  const written = texts.find((item) =>
    item.trimStart().startsWith('{"element"'),
  );
  assert.ok(written, texts.join("\n").slice(-2000));
  const json = JSON.parse(written);
  const detail = JSON.stringify(json);
  assert.equal(json.element.matched, true, detail);
  assert.equal(json.element.value, "Status: js", detail);
  assert.ok(json.element.observationId, detail);
  assert.deepEqual(json.file.conditions, [0], detail);
  assert.match(json.timeout, /wait_timeout/, detail);
  return json;
}
