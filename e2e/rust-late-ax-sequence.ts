// VM-only direct-engine native-sequence late-action regression.
import assert from "node:assert/strict";
import { eventually } from "./rust-action-settle-helpers.js";
import { engineCall, startEngineCall } from "./rust-late-ax-wire.js";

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
export async function lateNativeSequence(context: {
  socket: string;
  session: string;
  fixturePid: number;
  readState: () => Promise<Fixture>;
  observe: (session: string, pid: number) => Promise<Observation>;
  start: (call: ReturnType<typeof startEngineCall>) => void;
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
  assert.ok(dialog?.id, "Dialog press is present in the original observation");
  const call = startEngineCall(socket, session, {
    method: "batch",
    observationId: observed.observationId,
    timeoutMs: 15_000,
    steps: [
      {
        kind: "native",
        identifier: "batch.dialog-press",
        request: {
          method: "press",
          observationId: observed.observationId,
          elementId: dialog.id,
        },
      },
      { kind: "press", identifier: "batch.increment" },
    ],
  });
  start(call);
  const reply = await call.result;
  finish();
  await receipt({
    case: "native-sequence-late",
    terminal: reply,
    fixture: await readState(),
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const data = reply.data?.data as {
    status: string;
    stoppedAt: number;
    requiresObservation: boolean;
    observationId?: string;
    steps: {
      status: string;
      dispatched?: boolean | null;
      errorCode?: string;
      message?: string;
    }[];
  };
  assert.equal(data.status, "uncertain");
  assert.equal(data.stoppedAt, 0);
  assert.equal(data.steps.length, 1);
  assert.equal(data.steps[0]?.status, "uncertain");
  assert.equal(data.steps[0]?.dispatched, null);
  assert.equal(
    data.steps[0]?.errorCode,
    "accessibility_action_outcome_unknown",
  );
  assert.match(data.steps[0]?.message ?? "", /do not replay/i);
  assert.equal(data.requiresObservation, true);
  assert.ok(data.observationId == null);
  const during = await readState();
  assert.equal(
    count(during, "dialog_opened"),
    count(before, "dialog_opened") + 1,
  );
  assert.equal(during.count, before.count, "later Increment did not run");
  const fresh = await observe(session, fixturePid);
  const dismiss = fresh.elements.find(
    (row) => row.identifier === "batch.dismiss-dialog",
  );
  assert.ok(dismiss?.id, "a fresh look found the distinct Dismiss control");
  const dismissed = await engineCall(socket, session, {
    method: "press",
    observationId: fresh.observationId,
    elementId: dismiss.id,
  });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed.error));
  const after = await eventually(
    readState,
    (state) =>
      count(state, "dialog_press_returned") ===
      count(before, "dialog_press_returned") + 1,
    "native sequence dialog dismissed",
  );
  assert.equal(after.count, before.count);
  assert.equal(
    count(after, "dialog_dismissed"),
    count(before, "dialog_dismissed") + 1,
  );
  await receipt({ case: "native-sequence-settled", fixture: after });
}
