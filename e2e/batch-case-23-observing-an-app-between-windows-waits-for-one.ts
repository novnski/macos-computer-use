import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { hiddenObserveDeadline } from "./batch-hidden-window-deadline.js";

export async function scenario23(suiteContext: {
  reset: typeof import("./batch.js").reset;
  command: typeof import("./batch.js").command;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
  dir: typeof import("./batch.js").dir;
  env: typeof import("./batch.js").env;
  decodePng: typeof import("./batch.js").decodePng;
  magentaBox: typeof import("./batch.js").magentaBox;
}) {
  const {
    reset,
    command,
    eventually,
    readState,
    events,
    call,
    app,
    ok,
    dir,
    env,
    decodePng,
    magentaBox,
  } = suiteContext;
  await reset();
  const firstStarted = Date.now();
  let timerIssued = false;
  let returnedAt = 0;
  let evidence: Record<string, unknown> = { firstStarted };
  try {
    await command("hide_window", "1000");
    timerIssued = true;
    const firstHidden = await eventually(
      readState,
      (value) => events(value, "window_hidden", firstStarted).length > 0,
      "fixture app hidden",
    );
    const hideEvent = events(firstHidden, "window_hidden", firstStarted)[0];
    assert.equal(
      hideEvent.appHidden,
      true,
      "fixture confirms its app is hidden",
    );
    assert.equal(hideEvent.visible, false, "fixture window is not visible");
    assert.equal(hideEvent.minimized, false);
    assert.ok(Number(hideEvent.windowId) > 0);

    const back = await call("macos_observe", {
      app: app(),
      includeScreenshot: true,
    });
    returnedAt = Date.now();
    const afterBack = await readState();
    evidence = {
      firstStarted,
      hideEvent,
      returnedAt,
      afterBack,
      response: back.data,
      error: back.error,
    };
    if (back.images[0]) {
      await writeFile(
        resolve(dir, "hidden-window-shown.png"),
        Buffer.from(back.images[0].data, "base64"),
      );
    }
    ok(back, "observe while the app comes back");
    const shown = events(afterBack, "window_shown", firstStarted).find(
      (event) => event.source === "scheduled",
    );
    assert.ok(
      shown && shown.at <= returnedAt,
      "the scheduled show preceded the returned image",
    );
    assert.equal(shown.appHidden, false);
    assert.equal(shown.visible, true);
    assert.equal(shown.windowId, hideEvent.windowId);
    assert.equal(
      back.images.length,
      1,
      JSON.stringify(back.data).slice(0, 400),
    );
    const image = back.data.screenshot;
    assert.ok(image?.pixelWidth > 0 && image?.bounds?.width > 0);
    const box = magentaBox(
      decodePng(Buffer.from(back.images[0].data, "base64")),
    );
    const shownWidth =
      ((box.maxX - box.minX + 1) * image.bounds.width) / image.pixelWidth;
    assert.ok(
      Math.abs(shownWidth - 140) <= 3,
      `post-show pixel width ${shownWidth}`,
    );
    evidence.postShowPixels = { box, shownWidth };

    // SIGSTOP suspends this test's own native fixture, reproducing a real unreadable AX
    // provider. A failed read is not evidence that the app has no window.
    const pid = firstHidden.pid;
    process.kill(pid, "SIGSTOP");
    try {
      const fault = await call("macos_observe", {
        app: app(),
        includeScreenshot: true,
      });
      evidence.axFault = { error: fault.error, ms: fault.ms, data: fault.data };
      assert.equal(fault.ok, false, "unreadable AX must refuse");
      assert.equal(fault.images.length, 0);
      assert.equal(fault.data.screenshotSkipped, undefined);
      assert.ok(
        [
          "accessibility_read_failed",
          "capture_privacy_incomplete",
          "capture_timeout",
          "app_unresponsive",
        ].includes(fault.error?.code ?? ""),
        JSON.stringify(fault.error),
      );
      assert.ok(fault.ms < 3500, `AX fault exceeded bound: ${fault.ms} ms`);
    } finally {
      process.kill(pid, "SIGCONT");
    }

    const secondStarted = Date.now();
    await command("hide_window", "0");
    const secondHidden = await eventually(
      readState,
      (value) => events(value, "window_hidden", secondStarted).length > 0,
      "fixture app hidden for good",
    );
    const secondEvent = events(secondHidden, "window_hidden", secondStarted)[0];
    assert.equal(secondEvent.appHidden, true);
    assert.equal(secondEvent.visible, false);
    assert.equal(secondEvent.windowId, hideEvent.windowId);

    const controller = new AbortController();
    let cancelledSettled = false;
    const pending = call(
      "macos_observe",
      { app: app(), includeScreenshot: true },
      controller.signal,
    ).then((value) => {
      cancelledSettled = true;
      return value;
    });
    try {
      await Bun.sleep(250);
      assert.equal(
        cancelledSettled,
        false,
        "hidden request is waiting before cancellation",
      );
    } finally {
      controller.abort();
    }
    const cancelled = await pending;
    evidence.cancelled = {
      error: cancelled.error,
      ms: cancelled.ms,
      data: cancelled.data,
    };
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.images.length, 0);
    assert.equal(cancelled.data.screenshotSkipped, undefined);
    assert.ok(
      cancelled.ms < 2000,
      `cancellation exceeded bound: ${cancelled.ms} ms`,
    );

    const socket =
      env.MACOS_COMPUTER_USE_ENGINE_SOCKET ??
      `${env.MACOS_COMPUTER_USE_SOCKET_PATH}.engine`;
    const deadline = await hiddenObserveDeadline(socket, pid, 400);
    evidence.deadline = deadline;
    assert.equal(deadline.enrollment?.ok, true, JSON.stringify(deadline));
    assert.equal(deadline.operationError, undefined, JSON.stringify(deadline));
    assert.equal(deadline.cleanup?.ok, true, JSON.stringify(deadline));
    assert.equal(deadline.cleanupError, undefined, JSON.stringify(deadline));
    assert.equal(deadline.reply?.ok, false);
    assert.equal(deadline.reply?.error?.code, "request_timeout");
    assert.equal(deadline.reply?.data, undefined);
    assert.ok(
      deadline.ms !== undefined && deadline.ms < 2000,
      `request deadline exceeded bound: ${deadline.ms} ms`,
    );

    const started = Date.now();
    const gone = await call("macos_observe", {
      app: app(),
      includeScreenshot: true,
    });
    const waitedMs = Date.now() - started;
    evidence = {
      ...evidence,
      secondEvent,
      waitedMs,
      skippedResponse: gone.data,
      skippedError: gone.error,
    };
    ok(gone, "fresh tree alone");
    assert.equal(gone.images.length, 0);
    assert.equal(gone.data.screenshotSkipped?.code, "window_not_found");
    assert.ok(
      gone.data.observationId,
      "text-only result has fresh observation authority",
    );
    assert.equal(gone.data.screenshot, undefined);
    assert.ok(waitedMs >= 2500, "waited for a window");
    return {
      screenshotSkipped: gone.data.screenshotSkipped,
      shownWidth,
      waitedMs,
    };
  } finally {
    try {
      // Drain the first scheduled callback even if the early-image assertion failed.
      if (timerIssued) {
        await eventually(
          readState,
          (value) =>
            events(value, "window_shown", firstStarted).some(
              (event) => event.source === "scheduled",
            ),
          "scheduled show drained",
        );
      }
    } finally {
      const cleanupStarted = Date.now();
      await command("show_window");
      const cleanup = await eventually(
        readState,
        (value) =>
          events(value, "window_shown", cleanupStarted).some(
            (event) => event.source === "cleanup",
          ),
        "fixture restored",
      );
      await writeFile(
        resolve(dir, "hidden-window-evidence.json"),
        JSON.stringify({ ...evidence, cleanup }, null, 2),
      );
      await Bun.sleep(300);
    }
  }
}
