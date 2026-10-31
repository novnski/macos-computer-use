import assert from "node:assert/strict";
import { resolve } from "node:path";
export async function scenario15(suiteContext: {
  dir: typeof import("./waits.js").dir;
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  event: typeof import("./waits.js").event;
}) {
  const { dir, command, state, call, target, event } = suiteContext;

  const path = resolve(dir, "combined.txt");
  const before = Date.now();
  await command(state, "add_button", 400);
  await command(state, "create_file", path, 1300);
  const all = await call(suiteContext.main, "macos_wait", {
    app: target(),
    mode: "all",
    conditions: [
      { kind: "element", state: "appears", match: { title: "Ready" } },
      { kind: "file", path, state: "exists" },
    ],
  });
  assert.equal(all.ok, true, JSON.stringify(all.error));
  assert.deepEqual(all.data.matchedConditions, [0, 1]);
  const fileAt = (await event(state, "create_file", before)).at;
  const buttonAt = (await event(state, "add_button", before)).at;
  assert.ok(Number(all.data.matchedAtEpochMs) >= fileAt - 2);
  const anyPath = resolve(dir, "any.txt");
  await command(state, "create_file", anyPath, 600);
  const any = await call(suiteContext.main, "macos_wait", {
    app: target(),
    mode: "any",
    observe: false,
    conditions: [
      { kind: "element", state: "appears", match: { title: "Never shown" } },
      { kind: "file", path: anyPath, state: "exists" },
    ],
  });
  assert.equal(any.ok, true, JSON.stringify(any.error));
  assert.deepEqual(any.data.matchedConditions, [1]);
  assert.equal(any.data.observation, undefined);
  await command(state, "remove_button", 0);
  return {
    allElapsedMs: all.data.elapsedMs,
    buttonAfterMs: buttonAt - before,
    fileAfterMs: fileAt - before,
    anyElapsedMs: any.data.elapsedMs,
  };
}
