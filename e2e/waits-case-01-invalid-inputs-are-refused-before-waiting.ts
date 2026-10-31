import assert from "node:assert/strict";
export async function scenario1(suiteContext: {
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  condition: typeof import("./waits.js").condition;
  target: typeof import("./waits.js").target;
}) {
  const { call, condition, target } = suiteContext;

  const refusals: Record<string, string> = {};
  const expect = async (
    label: string,
    args: Record<string, unknown>,
    code: string,
  ) => {
    const result = await call(suiteContext.main, "macos_wait", args);
    assert.equal(result.ok, false, label);
    assert.equal(
      result.error?.code,
      code,
      `${label}: ${JSON.stringify(result.error)}`,
    );
    refusals[label] = result.error?.message ?? "";
  };
  await expect(
    "relative file path",
    {
      conditions: condition({
        kind: "file",
        path: "relative.txt",
        state: "exists",
      }),
    },
    "invalid_condition",
  );
  await expect(
    "element without app",
    {
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Ready" },
      }),
    },
    "invalid_condition",
  );
  await expect(
    "valueChanged without starting element",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "valueChanged",
        match: { identifier: "waits.missing" },
      }),
    },
    "invalid_condition",
  );
  await expect(
    "sheet closed with no sheet open",
    {
      app: target(),
      conditions: condition({
        kind: "window",
        event: "closed",
        type: "sheet",
      }),
    },
    "invalid_condition",
  );
  await expect(
    "launched without bundleId",
    { conditions: condition({ kind: "app", event: "launched" }) },
    "invalid_condition",
  );
  await expect(
    "missing app",
    {
      app: "dev.novnski.macos-computer-use.fixture.waits.absent",
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "x" },
      }),
    },
    "app_not_running",
  );
  // Refusals name the field (round 2, d2b53cf2).
  assert.match(
    refusals["launched without bundleId"],
    /conditions\[0\]\.bundleId is required/,
  );
  assert.match(refusals["element without app"], /pass app/);
  const zod = await call(suiteContext.main, "macos_wait", { conditions: [] });
  assert.equal(zod.ok, false);
  refusals["empty conditions (schema)"] =
    zod.error?.message.slice(0, 200) ?? "";
  return { refusals };
}
