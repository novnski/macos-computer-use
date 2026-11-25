import assert from "node:assert/strict";
import { resolve } from "node:path";
import { call, condition } from "./waits-support.js";
export async function scenario19(suiteContext: {
  dir: typeof import("./waits.js").dir;
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  target: typeof import("./waits.js").target;
  main: typeof import("./waits.js").main;
}) {
  const { dir, command, state, target } = suiteContext;

  const path = resolve(dir, "wait-result.txt");
  await command(state, "set_label", "Status: native wait", 1500);
  const element = await call(suiteContext.main, "macos_wait", {
    app: target(),
    timeoutMs: 8000,
    observe: true,
    conditions: condition({
      kind: "element",
      state: "valueChanged",
      match: { identifier: "waits.status" },
    }),
  });
  assert.ok(element.ok, JSON.stringify(element.error));
  assert.equal(
    element.data.conditions[0].detail.element.value,
    "Status: native wait",
  );
  assert.ok(element.data.observation?.observationId);
  await command(state, "create_file", path, 500);
  const file = await call(suiteContext.main, "macos_wait", {
    timeoutMs: 8000,
    conditions: condition({ kind: "file", path, state: "exists" }),
  });
  assert.ok(file.ok, JSON.stringify(file.error));
  assert.deepEqual(file.data.matchedConditions, [0]);
  const timeout = await call(suiteContext.main, "macos_wait", {
    app: target(),
    timeoutMs: 500,
    conditions: condition({
      kind: "element",
      state: "appears",
      match: { title: "Never shown" },
    }),
  });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.error?.code, "wait_timeout");
  return {
    element: element.data.conditions,
    file: file.data.matchedConditions,
    timeout: timeout.error.code,
  };
}
