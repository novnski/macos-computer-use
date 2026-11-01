import assert from "node:assert/strict";
export async function scenario12(suiteContext: {
  timed: typeof import("./waits.js").timed;
  bundles: typeof import("./waits.js").bundles;
  condition: typeof import("./waits.js").condition;
  helperBundle: typeof import("./waits.js").helperBundle;
  pids: typeof import("./waits.js").pids;
}) {
  const { timed, bundles, condition, helperBundle, pids } = suiteContext;

  const launched = await timed(
    "app launched",
    ["launch_helper", bundles.WaitsHelper, 700],
    "helper_launch_requested",
    {
      conditions: condition({
        kind: "app",
        event: "launched",
        bundleId: helperBundle,
      }),
    },
  );
  const helperPid = Number(launched.result.data.conditions[0].detail.pid);
  assert.ok(helperPid > 0);
  pids.push(helperPid);
  const terminated = await timed(
    "app terminated",
    ["quit_helper", 700],
    "helper_quit_requested",
    {
      conditions: condition({
        kind: "app",
        event: "terminated",
        bundleId: helperBundle,
      }),
    },
  );
  return { launched: launched.row, terminated: terminated.row, helperPid };
}
