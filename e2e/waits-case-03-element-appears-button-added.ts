import assert from "node:assert/strict";
export async function scenario3(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  readyObservation: string;
  readyElement: string;
}) {
  const { timed, target, condition } = suiteContext;

  const { result, row } = await timed(
    "element appears",
    ["add_button", 700],
    "add_button",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Ready" },
      }),
    },
  );
  assert.deepEqual(result.data.matchedConditions, [0]);
  const observation = result.data.observation as {
    observationId: string;
    elements: { elementId: string; role: string; title: string }[];
  };
  suiteContext.readyObservation = observation.observationId;
  suiteContext.readyElement =
    observation.elements.find(
      (item) => item.role === "AXButton" && item.title === "Ready",
    )?.elementId ?? "";
  assert.ok(
    suiteContext.readyElement,
    "Ready button in the returned observation",
  );
  return row;
}
