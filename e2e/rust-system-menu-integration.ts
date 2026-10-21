// Imported by the VM-only lifecycle suite; importing starts no apps or fixtures.
import assert from "node:assert/strict";
import { frontmostApp } from "./focus-guard.js";
import {
  data,
  eventually,
  refused,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

export async function verifySystemMenuIntegration(
  lab: Awaited<ReturnType<typeof setup>>,
  pid: number,
  originalForegroundPid: number,
) {
  const target = { kind: "pid", pid };
  const read = async () => {
    const snapshot = data<Snapshot>(
      await lab.call({ method: "system_read", kind: "app", target }),
    );
    assert(snapshot.observationId && !snapshot.truncated);
    const window = snapshot.windows.find((row) =>
      row.title.startsWith("changed-private-title"),
    );
    assert(window?.actionable);
    return { snapshot, window };
  };
  const raise = (snapshot: Snapshot, windowId: string) =>
    lab.call({
      method: "system_action",
      observationId: snapshot.observationId,
      action: "raise",
      windowId,
    });
  await eventually(
    async () => frontmostApp().pid,
    (current) => current === originalForegroundPid,
    "earlier background actions have restored the original foreground",
  );
  const beforeInvocations = (await lab.readFixture()).menuInvocations;
  const beforeList = await read();
  const listing = data<{
    background: boolean;
    truncated: boolean;
    items: { path: string[]; enabled: boolean }[];
  }>(
    await lab.call({
      method: "menu_list",
      target,
      menu: "Lifecycle",
      depth: 2,
      limit: 10,
    }),
  );
  const path = ["Lifecycle", "Rename Window private-734296"];
  assert(listing.background && !listing.truncated);
  assert(
    listing.items.some(
      (row) => row.enabled && JSON.stringify(row.path) === JSON.stringify(path),
    ),
    "real fixture menu command is listed",
  );
  assert(
    data<{ requiresObservation: boolean }>(
      await raise(beforeList.snapshot, beforeList.window.id),
    ).requiresObservation,
    "menu listing preserves existing lifecycle authority",
  );

  const beforeInvoke = await read();
  const invoked = data<{
    dispatched: boolean;
    keyRoute: { route: string; menuPath: string[] };
  }>(await lab.call({ method: "menu_invoke", target, path }));
  assert(invoked.dispatched);
  assert.equal(invoked.keyRoute.route, "menu");
  assert.deepEqual(invoked.keyRoute.menuPath, path);
  await eventually(
    lab.readFixture,
    (state) =>
      state.menuInvocations === beforeInvocations + 1 &&
      state.windows[0]?.title === "changed-private-title-menu-734296",
    "one native menu callback changed the window",
  );
  refused(
    await raise(beforeInvoke.snapshot, beforeInvoke.window.id),
    "element_changed",
  );
  const fresh = await read();
  assert.equal(fresh.window.title, "changed-private-title-menu-734296");
  assert(
    data<{ requiresObservation: boolean }>(
      await raise(fresh.snapshot, fresh.window.id),
    ).requiresObservation,
    "fresh lifecycle authority raises the changed window",
  );
  assert.equal(
    (await lab.readFixture()).menuInvocations,
    beforeInvocations + 1,
    "lifecycle actions never replay the menu command",
  );
  await eventually(
    async () => frontmostApp().pid,
    (current) => current === originalForegroundPid,
    "menu and lifecycle background actions preserve foreground",
  );
}
