// VM-only exact request cancellation after a real late batch press begins.
import assert from "node:assert/strict";
import { eventually } from "./rust-action-settle-helpers.js";
import {
  cancelEngineCall,
  engineCall,
  startEngineCall,
} from "./rust-late-ax-wire.js";

type Fixture = {
  pid: number;
  count: number;
  events: { name: string; at: number }[];
};
type Observation = {
  observationId: string;
  app: { pid: number };
  elements: { id: string; identifier?: string; title?: string }[];
};
export async function lateBatchCancellation(context: {
  socket: string;
  session: string;
  fixturePid: number;
  readState: () => Promise<Fixture>;
  observe: (session: string, pid: number) => Promise<Observation>;
  start: (call: ReturnType<typeof startEngineCall>) => void;
  settled: () => boolean;
  finish: () => void;
  receipt: (value: Record<string, unknown>) => Promise<void>;
}) {
  const {
    socket,
    session,
    fixturePid,
    readState,
    observe,
    start,
    settled,
    finish,
    receipt,
  } = context;
  const count = (state: Fixture, name: string) =>
    state.events.filter((event) => event.name === name).length;
  const before = await readState();
  const observed = await observe(session, fixturePid);
  const dialog = observed.elements.find(
    (row) => row.identifier === "batch.dialog-press",
  );
  const increment = observed.elements.find(
    (row) => row.identifier === "batch.increment",
  );
  assert.ok(dialog?.id && increment?.id);
  const call = startEngineCall(socket, session, {
    method: "native_batch",
    app: String(fixturePid),
    observationId: observed.observationId,
    steps: [
      { type: "click", elementId: dialog.id },
      { type: "click", elementId: increment.id },
    ],
    finalCapture: true,
  });
  start(call);
  const opened = await eventually(
    readState,
    (state) =>
      count(state, "dialog_opened") === count(before, "dialog_opened") + 1,
    "batch dialog opened before cancellation",
    2_500,
  );
  assert.ok(
    Date.now() - call.startedAt < 2_800,
    "cancel before the AX timeout budget",
  );
  assert.equal(settled(), false, "batch is still running at cancellation");
  const cancelledAt = Date.now();
  await cancelEngineCall(socket, call.id);
  const reply = await call.result;
  finish();
  await receipt({
    case: "batch-cancel-after-dialog-open",
    requestId: call.id,
    cancelledAt,
    terminal: reply,
    fixtureAtCancel: opened,
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const data = reply.data?.data as {
    status: string;
    requiresObservation: boolean;
    observationId?: string;
    error?: { outcome?: string; details?: Record<string, unknown> };
    finalCapture?: {
      skipped?: string;
      screenshot?: unknown;
      observationId?: unknown;
    };
    steps: {
      status: string;
      dispatched?: boolean;
      result?: { lateAction?: unknown };
    }[];
  };
  assert.equal(data.status, "stopped");
  assert.equal(data.error?.outcome, "unknown");
  assert.equal(data.error?.details?.replay, false);
  assert.equal(data.error?.details?.postDispatch, true);
  assert.equal(data.error?.details?.followupCode, "cancelled_after_dispatch");
  assert.deepEqual(data.error?.details?.lateAction, {
    action: "AXPress",
    axError: -25204,
  });
  assert.equal(data.steps[0]?.status, "dispatched");
  assert.equal(data.steps[0]?.dispatched, true);
  assert.deepEqual(data.steps[0]?.result?.lateAction, {
    action: "AXPress",
    axError: -25204,
  });
  assert.equal(data.steps[1]?.status, "not_executed");
  assert.equal(data.requiresObservation, true);
  assert.ok(data.observationId == null);
  assert.equal(typeof data.finalCapture?.skipped, "string");
  assert.equal(data.finalCapture?.screenshot, undefined);
  assert.equal(data.finalCapture?.observationId, undefined);
  const oldAck = await engineCall(socket, session, {
    method: "observation_published",
    observationId: observed.observationId,
  });
  assert.equal(oldAck.ok, false);
  assert.equal(oldAck.error?.code, "stale_observation");
  const after = await eventually(
    readState,
    (state) =>
      count(state, "dialog_press_returned") ===
      count(before, "dialog_press_returned") + 1,
    "cancelled batch dialog handler returns",
    12_000,
  );
  assert.equal(
    count(after, "dialog_opened"),
    count(before, "dialog_opened") + 1,
  );
  assert.equal(
    count(after, "dialog_dismissed"),
    count(before, "dialog_dismissed"),
  );
  assert.equal(after.count, before.count, "no later Increment was sent");
  await receipt({ case: "batch-cancel-settled", fixture: after, oldAck });
}
