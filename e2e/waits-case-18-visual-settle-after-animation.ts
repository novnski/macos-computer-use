import assert from "node:assert/strict";
export async function scenario18(suiteContext: {
  skipVisual: typeof import("./waits.js").skipVisual;
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  event: typeof import("./waits.js").event;
  latencies: typeof import("./waits.js").latencies;
}) {
  const {
    skipVisual,
    command,
    state,
    call,
    target,
    condition,
    event,
    latencies,
  } = suiteContext;

  if (skipVisual) return { blocked: "skipped by --skip-visual" };
  const before = Date.now();
  await command(state, "animate", 2000, 300);
  const result = await call(suiteContext.main, "macos_wait", {
    app: target(),
    timeoutMs: 12000,
    conditions: condition({ kind: "visualSettle", quietMs: 400 }),
  });
  if (
    [
      "screen_recording_consent_required",
      "screen_recording_permission_required",
    ].includes(result.error?.code ?? "")
  )
    return { blocked: result.error?.code, message: result.error?.message };
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const end = await event(state, "animate_end", before);
  const start = await event(state, "animate_start", before);
  const detail = result.data.conditions[0].detail;
  const lateBy = Number(result.data.matchedAtEpochMs) - (end.at + 400);
  assert.ok(
    lateBy >= -80,
    `settled ${-lateBy} ms before animation end + quiet`,
  );
  assert.ok(detail.changeFrames >= 10, JSON.stringify(detail));
  const row = {
    label: "visual settle",
    trigger: result.data.trigger,
    nativeLatencyMs: Math.round(lateBy),
    clientLatencyMs: Date.now() - (end.at + 400),
    note: "measured from animation end + quietMs",
    animationMs: end.at - start.at,
    detail,
  };
  latencies.push(row);
  await command(state, "animate", 3000, 100);
  const busy = await call(suiteContext.main, "macos_wait", {
    app: target(),
    timeoutMs: 1500,
    conditions: condition({ kind: "visualSettle", quietMs: 500 }),
  });
  assert.equal(
    busy.error?.code,
    "wait_timeout",
    JSON.stringify(busy.error ?? busy.data),
  );
  await event(state, "animate_end", Date.now() - 1000);
  return { settle: row, whileAnimating: busy.error?.code };
}
