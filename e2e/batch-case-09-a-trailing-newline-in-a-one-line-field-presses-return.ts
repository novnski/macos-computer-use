import assert from "node:assert/strict";
export async function scenario9(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
}) {
  const { reset, observe, call, ok, eventually, readState, events } =
    suiteContext;

  await reset();
  const startedAt = Date.now();
  const observation = await observe();
  const typed = await call("macos_type_text", {
    observationId: observation.observationId,
    text: "Grace Hopper\n",
  });
  ok(typed, "type with a trailing newline");
  assert.equal(typed.data.submitted, "return", JSON.stringify(typed.data));
  const after = await eventually(
    readState,
    (value) => events(value, "name_submitted", startedAt).length === 1,
    "Return reached the field",
  );
  assert.equal(after.name, "Grace Hopper");
  assert.equal(
    events(after, "name_submitted", startedAt)[0].value,
    "Grace Hopper",
  );
  return { result: typed.data, name: after.name };
}
