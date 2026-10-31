import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
export async function scenario27(suiteContext: {
  foregroundAllowed: typeof import("./ax-actions.js").foregroundAllowed;
  skipped: typeof import("./ax-actions.js").skipped;
  dir: typeof import("./ax-actions.js").dir;
  root: typeof import("./ax-actions.js").root;
  ok: typeof import("./ax-actions.js").ok;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  state: typeof import("./ax-actions.js").state;
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  until: typeof import("./ax-actions.js").until;
  refused: typeof import("./ax-actions.js").refused;
}) {
  const {
    foregroundAllowed,
    skipped,
    dir,
    root,
    ok,
    fixtureCommand,
    state,
    call,
    app,
    until,
    refused,
  } = suiteContext;

  if (!foregroundAllowed) {
    skipped.push("stopped app shortcut (opens the status menu)");
    return { skipped: true };
  }
  const menuTool = resolve(dir, "menu");
  execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuTool], {
    cwd: root,
    stdio: "pipe",
  });
  const worker = Number((await ok("macos_permissions")).pid);
  // The fixture keeps the last 200 validations: start from none, and from a quiet menu
  // (AppKit validates a menu at most about once per second).
  await fixtureCommand("clear");
  await Bun.sleep(1200);
  const validations = async () =>
    ((await state()) as { validations?: unknown[] }).validations?.length ?? 0;
  const before = await validations();
  const pressed = JSON.parse(
    spawnSync(
      menuTool,
      [
        "menu",
        String(worker),
        "AX Actions Fixture",
        "Stop using AX Actions Fixture",
      ],
      { encoding: "utf8" },
    ).stdout || "{}",
  );
  assert.equal(pressed.ok, true, JSON.stringify(pressed).slice(0, 300));
  // The menu's action runs after the press returns: wait until the Stop is in force (an
  // observe reads no menus).
  const stoppedNow = async () =>
    (await call("macos_observe", { app: app(), limit: 1 })).error?.code;
  try {
    await until(
      stoppedNow,
      (code) => code === "app_stopped_by_user",
      "Stop in force",
    );
    const error = await refused(
      "macos_press_key",
      { app: app(), key: "cmd+j" },
      "app_stopped_by_user",
    );
    await Bun.sleep(300);
    assert.equal(await validations(), before);
    return error;
  } finally {
    await call("turn_ended");
    await until(stoppedNow, (code) => code === undefined, "Stop cleared");
  }
}
