import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  count,
  type Envelope,
  type mark,
} from "./batch-late-activity-support.js";
import { eventually, type FixtureState, type Json } from "./batch-support.js";

type Trace = ReturnType<typeof mark>;
type Context = {
  pub: (
    name: string,
    args: Record<string, unknown>,
    trace?: Trace,
    signal?: AbortSignal,
  ) => Promise<Envelope>;
  observe: () => Promise<Json>;
  targetId: (observation: Json, title: string) => string;
  readState: () => Promise<FixtureState>;
  waitRow: (
    identity: (row: Json) => boolean,
    expected: (row: Json) => boolean,
  ) => Promise<Json>;
  unknownRow: (row: Json) => boolean;
  countAfter: (name: string, prior: number) => Promise<FixtureState>;
  traces: { cancelled: Trace; stopped: Trace };
  menu: string;
};

export async function verifyInterruptions(ctx: Context): Promise<Json> {
  const {
    pub,
    observe,
    targetId,
    readState,
    waitRow,
    unknownRow,
    countAfter,
    traces,
    menu,
  } = ctx;
  // A pre-sleep fixture marker establishes dispatch before cancellation is sent.
  const cancelObservation = await observe();
  const cancelBefore = await readState();
  const controller = new AbortController();
  const cancelling = pub(
    "macos_click",
    {
      observationId: cancelObservation.observationId,
      elementId: targetId(cancelObservation, "Slow press"),
      summary: "Late Activity cancelled",
    },
    traces.cancelled,
    controller.signal,
  ).then(
    (value) => ({ returned: true as const, value }),
    () => ({ returned: false as const }),
  );
  const cancelStarted = await countAfter(
    "slow_started",
    count(cancelBefore, "slow_started"),
  );
  controller.abort();
  const cancelReply = await cancelling;
  if (cancelReply.returned) {
    assert.ok(
      cancelReply.value.data?.outcome === "unknown" ||
        cancelReply.value.error?.details?.outcome === "unknown",
    );
  }
  const cancelAfter = await countAfter(
    "slow_pressed",
    count(cancelBefore, "slow_pressed"),
  );
  const cancelled = await waitRow(
    (row) => row.summary === "Late Activity cancelled",
    unknownRow,
  );

  // A distinct fresh observation precedes the Stop trial. The menu helper sends each leaf once.
  const worker = await pub("macos_permissions", {});
  const appPid = Number(worker.data?.pid);
  assert.ok(appPid > 0);
  const stopObservation = await observe();
  const stopBefore = await readState();
  const pending = pub(
    "macos_click",
    {
      observationId: stopObservation.observationId,
      elementId: targetId(stopObservation, "Slow press"),
      summary: "Late Activity stopped",
    },
    traces.stopped,
  ).then(
    (value) => ({ returned: true as const, value }),
    () => ({ returned: false as const }),
  );
  const stopStarted = await countAfter(
    "slow_started",
    count(stopBefore, "slow_started"),
  );
  const menuAction = (title: string) =>
    JSON.parse(
      spawnSync(menu, [title, String(appPid)], {
        encoding: "utf8",
        timeout: 8_000,
      }).stdout || "{}",
    ) as Json;
  const stopped = menuAction("Stop all computer use");
  assert.equal(stopped.pressed, true, JSON.stringify(stopped));
  assert.equal(stopped.closed, true, JSON.stringify(stopped));
  const stoppedState = await eventually(
    async () => (await pub("macos_feedback", {})).data,
    (value) =>
      value?.paused === true &&
      value?.stoppedAll === true &&
      value?.keepAwake?.systemSleepPrevented === false,
    "Stop applied and power released",
    5_000,
  );
  const stopReply = await pending;
  if (stopReply.returned) {
    assert.ok(
      stopReply.value.data?.outcome === "unknown" ||
        stopReply.value.error?.details?.outcome === "unknown",
    );
  }
  const stopAfter = await countAfter(
    "slow_pressed",
    count(stopBefore, "slow_pressed"),
  );
  const stoppedRow = await waitRow(
    (row) => row.summary === "Late Activity stopped",
    unknownRow,
  );
  assert.equal(
    stoppedRow.state,
    "stopped",
    "Stop state survives the eventual unknown reply",
  );
  // Resume is sent only after Stop and menu closure were independently confirmed.
  const resumed = menuAction("Resume computer use");
  assert.equal(resumed.pressed, true, JSON.stringify(resumed));
  assert.equal(resumed.closed, true, JSON.stringify(resumed));
  await eventually(
    async () => (await pub("macos_feedback", {})).data,
    (value) => value?.paused === false && value?.stoppedAll === false,
    "Resume applied",
    5_000,
  );
  const response = (
    result: { returned: false } | { returned: true; value: Envelope },
  ) =>
    result.returned
      ? {
          returned: true,
          ok: result.value.ok,
          outcome:
            result.value.data?.outcome ?? result.value.error?.details?.outcome,
          replay:
            result.value.data?.replay ?? result.value.error?.details?.replay,
        }
      : { returned: false };
  return {
    cancelled,
    stoppedRow,
    stop: {
      stopped,
      paused: stoppedState?.paused,
      systemSleepPrevented: stoppedState?.keepAwake?.systemSleepPrevented,
      resumed,
    },
    responses: {
      cancelled: response(cancelReply),
      stopped: response(stopReply),
    },
    trials: {
      cancelled: {
        startedBefore: count(cancelBefore, "slow_started"),
        startedAfter: count(cancelStarted, "slow_started"),
        completedBefore: count(cancelBefore, "slow_pressed"),
        completedAfter: count(cancelAfter, "slow_pressed"),
      },
      stopped: {
        startedBefore: count(stopBefore, "slow_started"),
        startedAfter: count(stopStarted, "slow_started"),
        completedBefore: count(stopBefore, "slow_pressed"),
        completedAfter: count(stopAfter, "slow_pressed"),
      },
    },
  };
}
