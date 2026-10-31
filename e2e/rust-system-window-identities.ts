import assert from "node:assert/strict";
import {
  type actionWireProbe,
  data,
  refused,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

export async function verifySystemWindowIdentities(
  lab: Awaited<ReturnType<typeof setup>>,
  snapshot: Snapshot,
  act: ReturnType<typeof actionWireProbe>["act"],
) {
  const native = await lab.readFixture();
  for (const title of ["Twin A", "Twin B"]) {
    const observed = snapshot.windows.find((row) => row.title === title);
    const actual = native.windows.find((row) => row.title === title);
    assert(observed?.actionable && observed.match === "window_id");
    assert(actual && typeof actual.windowId === "number");
    assert.equal(observed.windowId, actual.windowId);
  }
  const twin = snapshot.windows.find((row) => row.title === "Twin A");
  assert(twin);
  assert.notEqual(
    twin.windowId,
    snapshot.windows.find((row) => row.title === "Twin B")?.windowId,
    "same-frame windows have distinct native IDs",
  );
  refused(
    await act(
      snapshot.observationId,
      "raise",
      { windowId: twin.id },
      "system-b",
    ),
    "stale_observation",
  );
  const raised = data<{
    before: { windowId: number };
    after: { windowId: number };
    requiresObservation: boolean;
  }>(await act(snapshot.observationId, "raise", { windowId: twin.id }));
  assert(raised.requiresObservation);
  assert.equal(raised.before.windowId, twin.windowId);
  assert.equal(raised.after.windowId, twin.windowId);
  return { native: native.windows, observed: snapshot.windows, raised };
}
