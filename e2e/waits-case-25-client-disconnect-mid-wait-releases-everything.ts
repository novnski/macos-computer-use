import assert from "node:assert/strict";
import { resolve } from "node:path";
export async function scenario25(suiteContext: {
  connect: typeof import("./waits.js").connect;
  waitsIdle: typeof import("./waits.js").waitsIdle;
  call: typeof import("./waits.js").call;
  target: typeof import("./waits.js").target;
  dir: typeof import("./waits.js").dir;
  helperBundle: typeof import("./waits.js").helperBundle;
  waitRegistered: typeof import("./waits.js").waitRegistered;
  watcher: typeof import("./waits.js").watcher;
  resourcesClear: typeof import("./waits.js").resourcesClear;
}) {
  const {
    connect,
    waitsIdle,
    call,
    target,
    dir,
    helperBundle,
    waitRegistered,
    resourcesClear,
  } = suiteContext;

  const other = await connect("waits-e2e-disconnect");
  await waitsIdle();
  const pending = call(other, "macos_wait", {
    app: target(),
    timeoutMs: 30000,
    conditions: [
      { kind: "element", state: "appears", match: { title: "Never shown" } },
      { kind: "file", path: resolve(dir, "never.txt"), state: "exists" },
      { kind: "app", event: "launched", bundleId: helperBundle },
    ],
  }).catch((error) => ({ error: String(error) }));
  await waitRegistered();
  const during = (await call(suiteContext.watcher, "macos_feedback")).data
    .waits;
  assert.equal(during.active, 1, JSON.stringify(during));
  // The connection's reader, not a watcher per wait, notices the disconnect (item 34).
  assert.ok(
    during.axObservers >= 1 &&
      during.fileSources >= 1 &&
      during.workspaceObservers >= 2,
    JSON.stringify(during),
  );
  const closedAt = Date.now();
  await other.close();
  const cleared = await resourcesClear("client disconnect");
  await pending;
  return {
    during,
    clearedWithinMs: Date.now() - closedAt,
    totals: cleared.totals,
  };
}
