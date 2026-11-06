import assert from "node:assert/strict";

type RecoveryAction = {
  requiresObservation: boolean;
  observationId?: string;
  elements?: unknown[];
  effect?: { kind: string; settled: boolean };
  postReadError?: string;
};

export function assertSettledRecovery(action: RecoveryAction) {
  assert.equal(action.requiresObservation, false);
  assert.ok(action.observationId);
  assert.ok(action.elements?.length);
  assert.equal(action.postReadError, undefined);
  assert.equal(action.effect?.kind, "changed");
  assert.equal(action.effect?.settled, true);
}

/**
 * Accessibility replies need the fixture's main thread, so a cleared mode is recovered once that
 * thread has been free of stalls for 1 s. If it never is, continue: the recovery oracle still
 * decides, and the artifact records the stalls.
 */
export async function waitForQuiet(
  read: () => Promise<{ uptimeMs: number; lastStallAtMs: number }>,
) {
  const started = performance.now();
  let state = await read();
  while (
    state.uptimeMs - state.lastStallAtMs < 1_000 &&
    performance.now() - started < 5_000
  ) {
    await Bun.sleep(20);
    state = await read();
  }
  return {
    waitedMs: Math.round(performance.now() - started),
    quiet: state.uptimeMs - state.lastStallAtMs >= 1_000,
  };
}

/**
 * A press can return while a stall still runs, and only the tick that ends it records it. Wait for
 * two advances longer than the 20 ms tick, so the artifact reports the stall. Bounded: a fixture
 * that never ticks again is reported as it stands.
 */
export async function stallRecorded<State extends { uptimeMs: number }>(
  read: () => Promise<State>,
): Promise<State> {
  const deadline = performance.now() + 2_000;
  let state = await read();
  let seen = state.uptimeMs;
  let advances = 0;
  while (advances < 2 && performance.now() < deadline) {
    await Bun.sleep(10);
    state = await read();
    if (state.uptimeMs - seen >= 30) {
      seen = state.uptimeMs;
      advances += 1;
    }
  }
  return state;
}
