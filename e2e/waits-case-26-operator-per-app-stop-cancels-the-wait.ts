import assert from "node:assert/strict";
export async function scenario26(suiteContext: {
  foreground: typeof import("./waits.js").foreground;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  connect: typeof import("./waits.js").connect;
  waitsIdle: typeof import("./waits.js").waitsIdle;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  waitRegistered: typeof import("./waits.js").waitRegistered;
  pressMenu: typeof import("./waits.js").pressMenu;
}) {
  const {
    foreground,
    call,
    connect,
    waitsIdle,
    target,
    condition,
    waitRegistered,
    pressMenu,
  } = suiteContext;

  if (!foreground)
    return {
      skipped: "opens the status menu; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    };
  // End the main session's task first so the Stop applies to the separate client only.
  await call(suiteContext.main, "turn_ended");
  const other = await connect("waits-e2e-stop");
  try {
    await waitsIdle();
    const pending = call(other, "macos_wait", {
      app: target(),
      timeoutMs: 20000,
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Never shown" },
      }),
    });
    await waitRegistered();
    const pressed = pressMenu("Waits Fixture", "Stop using Waits Fixture");
    if (!pressed.ok) {
      await call(other, "turn_ended");
      await pending;
      return {
        blocked: `status menu could not be pressed: ${JSON.stringify(pressed).slice(0, 300)}`,
      };
    }
    const result = await pending;
    assert.equal(
      result.error?.code,
      "app_stopped_by_user",
      JSON.stringify(result.error ?? result.data),
    );
    await call(other, "turn_ended");
    return { waitMs: result.ms, menu: pressed.pressed };
  } finally {
    await other.close();
  }
}
