import assert from "node:assert/strict";
import { resolve } from "node:path";
export async function scenario27(suiteContext: {
  foreground: typeof import("./waits.js").foreground;
  connect: typeof import("./waits.js").connect;
  waitsIdle: typeof import("./waits.js").waitsIdle;
  call: typeof import("./waits.js").call;
  target: typeof import("./waits.js").target;
  dir: typeof import("./waits.js").dir;
  waitRegistered: typeof import("./waits.js").waitRegistered;
  pressMenu: typeof import("./waits.js").pressMenu;
  main: typeof import("./waits.js").main;
}) {
  const {
    foreground,
    connect,
    waitsIdle,
    call,
    target,
    dir,
    waitRegistered,
    pressMenu,
  } = suiteContext;

  if (!foreground)
    return {
      skipped: "opens the status menu; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    };
  const other = await connect("waits-e2e-pause");
  try {
    // A target app makes the session active, so the status item (and Pause) is shown.
    await waitsIdle();
    const pending = call(other, "macos_wait", {
      app: target(),
      timeoutMs: 20000,
      conditions: [
        {
          kind: "element",
          state: "appears",
          match: { title: "Never shown" },
        },
        { kind: "file", path: resolve(dir, "never.txt"), state: "exists" },
      ],
    });
    await waitRegistered();
    const paused = pressMenu("Pause computer use");
    if (!paused.ok) {
      await call(other, "turn_ended");
      await pending;
      return {
        blocked: `status menu could not be pressed: ${JSON.stringify(paused).slice(0, 300)}`,
      };
    }
    const result = await pending;
    const resumed = pressMenu("Resume computer use");
    // The menu press returns before the worker's main thread applies it.
    let feedback = (await call(suiteContext.main, "macos_feedback")).data;
    for (let i = 0; i < 30 && feedback.paused !== false; i++) {
      await Bun.sleep(100);
      feedback = (await call(suiteContext.main, "macos_feedback")).data;
    }
    assert.equal(
      result.error?.code,
      "operator_paused",
      JSON.stringify(result.error ?? result.data),
    );
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(feedback.paused, false, "Resume took effect");
    return { waitMs: result.ms };
  } finally {
    await other.close();
  }
}
