import assert from "node:assert/strict";
import { resolve } from "node:path";
export async function scenario13(suiteContext: {
  dir: typeof import("./waits.js").dir;
  timed: typeof import("./waits.js").timed;
  condition: typeof import("./waits.js").condition;
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  event: typeof import("./waits.js").event;
  latencies: typeof import("./waits.js").latencies;
}) {
  const { dir, timed, condition, command, state, call, event, latencies } =
    suiteContext;

  const created = resolve(dir, "created.txt");
  const exists = await timed(
    "file exists",
    ["create_file", created, 700],
    "create_file",
    {
      conditions: condition({ kind: "file", path: created, state: "exists" }),
    },
  );
  const growing = resolve(dir, "growing.bin");
  const before = Date.now();
  await command(state, "write_file", growing, 6, 250, 300);
  const result = await call(suiteContext.main, "macos_wait", {
    conditions: condition({
      kind: "file",
      path: growing,
      state: "stable",
      stableMs: 600,
    }),
    timeoutMs: 15000,
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const last = await event(state, "file_last", before);
  const lateBy = Number(result.data.matchedAtEpochMs) - (last.at + 600);
  assert.ok(lateBy >= -60, `stable reported ${-lateBy} ms early`);
  const row = {
    label: "file stable",
    trigger: result.data.trigger,
    nativeLatencyMs: Math.round(lateBy),
    clientLatencyMs: Date.now() - (last.at + 600),
    note: "measured from last write + stableMs",
    events: result.data.events,
  };
  latencies.push(row);
  assert.equal(result.data.conditions[0].detail.size, 6 * 4096);
  return { exists: exists.row, stable: row };
}
