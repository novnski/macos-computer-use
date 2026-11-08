import assert from "node:assert/strict";
import { assertPrivateForegroundPolicy } from "./foreground-policy-file.js";
export async function scenario20(suiteContext: {
  foreground: typeof import("./waits.js").foreground;
  launchFixture: typeof import("./waits.js").launchFixture;
  companionState: typeof import("./waits.js").companionState;
  pids: typeof import("./waits.js").pids;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  pid: typeof import("./waits.js").pid;
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  readState: typeof import("./waits.js").readState;
  state: typeof import("./waits.js").state;
  command: typeof import("./waits.js").command;
}) {
  const {
    foreground,
    launchFixture,
    companionState,
    pids,
    call,
    timed,
    target,
    condition,
    readState,
    state,
    command,
  } = suiteContext;

  // Activation is foreground-only: by default the frontmost app is whatever the user has in
  // front, untouched; MACOS_COMPUTER_USE_E2E_FOREGROUND=1 puts a companion fixture in front instead.
  let companion = 0;
  if (foreground) {
    assertPrivateForegroundPolicy(
      (await call(suiteContext.main, "macos_permissions")).data,
    );
    companion = await launchFixture(companionState);
    pids.push(companion);
    const activated = await call(suiteContext.main, "macos_activate_app", {
      app: String(companion),
    });
    assert.equal(activated.ok, true, JSON.stringify(activated.error));
    await Bun.sleep(300);
  }
  const frontmost = Number(
    (await call(suiteContext.main, "macos_permissions")).data.frontmostPid,
  );
  assert.notEqual(
    frontmost,
    suiteContext.pid,
    "the target must be in the background",
  );
  if (foreground) assert.equal(frontmost, companion);
  const { row } = await timed(
    "background valueChanged",
    ["set_label", "Status: background", 700],
    "set_label",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "valueChanged",
        match: { identifier: "waits.status" },
      }),
    },
  );
  const appears = await timed(
    "background appears",
    ["add_button", 700],
    "add_button",
    {
      app: target(),
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Ready" },
      }),
    },
  );
  const after = Number(
    (await call(suiteContext.main, "macos_permissions")).data.frontmostPid,
  );
  const targetState = await readState(state);
  assert.notEqual(
    after,
    suiteContext.pid,
    "the wait must not raise the target",
  );
  assert.equal(targetState.active, false, "target stayed in the background");
  await command(state, "remove_button", 0);
  if (foreground) await command(companionState, "quit", 0);
  return {
    valueChanged: row,
    appears: appears.row,
    frontmost: foreground
      ? "companion fixture"
      : "user app, not activated by the test",
    frontmostPid: frontmost,
    frontmostAfter: after,
  };
}
