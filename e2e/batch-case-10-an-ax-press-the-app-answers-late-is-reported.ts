import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
export async function scenario10(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  element: typeof import("./batch.js").element;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  app: typeof import("./batch.js").app;
  dir: typeof import("./batch.js").dir;
}) {
  const {
    reset,
    observe,
    call,
    element,
    ok,
    eventually,
    readState,
    events,
    app,
    dir,
  } = suiteContext;
  await reset();
  const startedAt = Date.now();
  let slow: Awaited<ReturnType<typeof call>> | undefined;
  let stale: Awaited<ReturnType<typeof call>> | undefined;
  let failure: unknown;
  let detail: Record<string, unknown> | undefined;
  try {
    const observation = await observe();
    slow = await call("macos_click", {
      observationId: observation.observationId,
      elementId: element(observation, "AXButton", "Slow press").elementId,
    });
    // Passive fixture evidence resolves the attempted press; never send it again.
    const after = await eventually(
      readState,
      (value) => events(value, "slow_pressed", startedAt).length >= 1,
      "the late press reached the fixture",
      15_000,
    );
    assert.equal(events(after, "slow_pressed", startedAt).length, 1);
    ok(slow, "late press");
    assert.match(String(slow.data.message), /-25204/);
    assert.match(String(slow.data.message), /unconfirmed/i);
    assert.deepEqual(slow.data.lateAction, {
      action: "AXPress",
      axError: -25204,
    });
    assert.equal(slow.data.dispatched, true);
    assert.equal(slow.data.outcome, "unknown");
    assert.equal(slow.data.replay, false);
    assert.equal(slow.data.requiresObservation, true);
    assert.equal(slow.data.effect?.kind, "unknown");
    assert.equal(
      slow.data.observationId,
      undefined,
      "a busy post-timeout read grants no ID",
    );
    // A wait-only batch cannot dispatch input; the original consumed token must still refuse.
    stale = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [{ type: "wait", ms: 1 }],
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "stale_observation");
    assert.equal(
      events(await readState(), "slow_pressed", startedAt).length,
      1,
    );
    detail = { result: slow.data, evidence: "batch-late-slow-evidence.json" };
  } catch (error) {
    failure = error;
  }
  let evidenceError: unknown;
  try {
    const state = await readState().catch(() => undefined);
    await writeFile(
      resolve(dir, "batch-late-slow-evidence.json"),
      JSON.stringify(
        {
          startedAt,
          response: slow
            ? { ok: slow.ok, error: slow.error, data: slow.data }
            : null,
          staleProbe: stale ? { ok: stale.ok, error: stale.error } : null,
          fixture: state
            ? {
                pid: state.pid,
                count: state.count,
                slowPresses: events(state, "slow_pressed", startedAt),
              }
            : null,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    evidenceError = error;
  }
  if (failure !== undefined && evidenceError !== undefined)
    throw new AggregateError(
      [failure, evidenceError],
      "late press and evidence failed",
    );
  if (failure !== undefined) throw failure;
  if (evidenceError !== undefined) throw evidenceError;
  return detail;
}
