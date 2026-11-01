// VM fixture proof for a capture-ID input with a real, observed changed effect.
import assert from "node:assert/strict";

type Context = {
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  state: typeof import("./ax-actions.js").state;
};

export async function proveCaptureChange({
  clickFieldByCapture,
  state,
}: Context) {
  const before = await state();
  const click = await clickFieldByCapture({ effect: "full" });
  assert.equal(click.dispatched, true, JSON.stringify(click));
  assert.equal(
    click.requiresObservation,
    true,
    "capture-only click must not mint an AX successor",
  );
  const effect = click.effect as
    | {
        kind?: string;
        scope?: string;
        changes?: { role?: string; change?: string }[];
      }
    | undefined;
  assert.equal(effect?.scope, "full", JSON.stringify(effect));
  assert.equal(effect?.kind, "changed", JSON.stringify(effect));
  assert.ok(
    effect.changes?.some(
      (change) => change.role === "AXTextField" && change.change === "changed",
    ),
    "the full AX diff must include the field changed by the click",
  );
  const deadline = Date.now() + 5_000;
  let after = await state();
  while (after.fieldClicks === before.fieldClicks && Date.now() < deadline) {
    await Bun.sleep(50);
    after = await state();
  }
  assert.equal(
    after.fieldClicks,
    before.fieldClicks + 1,
    "exactly one field mouse-down reached the fixture",
  );
  assert.equal(
    after.fieldFocused,
    true,
    "the fixture confirms focus moved to the field",
  );
  return {
    click,
    evidence: {
      beforeClicks: before.fieldClicks,
      afterClicks: after.fieldClicks,
      focused: after.fieldFocused,
    },
  };
}
