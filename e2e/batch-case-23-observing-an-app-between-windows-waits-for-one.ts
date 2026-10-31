import assert from "node:assert/strict";
export async function scenario23(suiteContext: {
  reset: typeof import("./batch.js").reset;
  command: typeof import("./batch.js").command;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
}) {
  const { reset, command, eventually, readState, events, call, app, ok } =
    suiteContext;

  await reset();
  try {
    let before = Date.now();
    await command("hide_window", "1000");
    await eventually(
      readState,
      (value) => events(value, "window_hidden", before).length > 0,
      "window hidden",
    );
    const back = await call("macos_observe", {
      app: app(),
      includeScreenshot: true,
    });
    ok(back, "observe while the window comes back");
    assert.equal(
      back.images.length,
      1,
      JSON.stringify(back.data).slice(0, 400),
    );
    before = Date.now();
    await command("hide_window", "0");
    await eventually(
      readState,
      (value) => events(value, "window_hidden", before).length > 0,
      "window hidden for good",
    );
    // The fixture records the event when it orders the window out; the window server follows
    // asynchronously, and a capture in between still saw the window (gate of eadeafa).
    await eventually(
      async () => (await call("macos_observe", { app: app(), limit: 5 })).data,
      (value) =>
        !((value?.windows ?? []) as { onScreen?: boolean }[]).some(
          (window) => window.onScreen,
        ),
      "the window is off screen for the worker",
    );
    const started = Date.now();
    const gone = await call("macos_observe", {
      app: app(),
      includeScreenshot: true,
    });
    ok(gone, "the tree alone");
    assert.equal(gone.images.length, 0);
    assert.equal(gone.data.screenshotSkipped?.code, "window_not_found");
    assert.ok(Date.now() - started >= 2500, "waited for a window");
    return { skipped: gone.data.screenshotSkipped };
  } finally {
    const shown = Date.now();
    await command("show_window");
    await eventually(
      readState,
      (value) => events(value, "window_shown", shown).length > 0,
      "window back",
    );
    await Bun.sleep(300);
  }
}
