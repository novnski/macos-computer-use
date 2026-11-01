import assert from "node:assert/strict";
export async function scenario12(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  element: typeof import("./batch.js").element;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
}) {
  const { reset, readState, observe, call, element, ok, eventually } =
    suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const shortcut = await call("macos_press_key", {
    observationId: observation.observationId,
    key: "cmd+ctrl+shift+9",
  });
  assert.equal(
    shortcut.error?.code,
    "shortcut_requires_foreground",
    JSON.stringify(shortcut.error),
  );
  const volume = element(observation, "AXSlider", "Output volume");
  const word = await call("macos_set_value", {
    observationId: observation.observationId,
    elementId: volume.elementId,
    text: "loud",
  });
  assert.equal(word.error?.code, "invalid_input", JSON.stringify(word.error));
  assert.match(word.error?.message ?? "", /takes a number.*Nothing was sent/);
  const stepped = await call("macos_set_value", {
    observationId: observation.observationId,
    elementId: volume.elementId,
    text: "0.5",
  });
  ok(stepped, "the same observation sets the slider after two refusals");
  assert.equal(stepped.data.slider.route, "increment");
  assert.equal(stepped.data.slider.value, 0.5);
  const afterStep = await eventually(
    readState,
    (value) => value.stepSlider === 0.5,
    "the step slider reached 0.5",
  );
  const fresh = await observe();
  const settable = await call("macos_set_value", {
    observationId: fresh.observationId,
    elementId: element(fresh, "AXSlider").elementId,
    text: "60",
  });
  ok(settable, "set a settable slider by number");
  assert.equal(settable.data.slider.route, "value");
  assert.equal(settable.data.slider.value, 60);
  await eventually(
    readState,
    (value) => value.slider === 60,
    "the slider reached 60",
  );
  assert.equal(afterStep.count, start.count);
  return { stepped: stepped.data.slider, settable: settable.data.slider };
}
