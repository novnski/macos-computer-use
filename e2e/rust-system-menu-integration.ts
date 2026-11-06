// Imported by the VM-only lifecycle suite; importing starts no apps or fixtures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";
import {
  data,
  eventually,
  refused,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

// Hold the production per-UID lock from another process, so both domains must refuse before
// touching their native fixture or consuming lifecycle authority. This helper runs only after
// the lifecycle harness has verified that it is inside the VM.
async function withMutationLock<T>(check: () => Promise<T>): Promise<T> {
  const holder = spawn(
    "/usr/bin/python3",
    [
      "-u",
      "-c",
      [
        "import fcntl, os, sys",
        "p=f'/private/tmp/macos-computer-use-rust-action-{os.getuid()}.lock'",
        "fd=os.open(p,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)",
        "fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)",
        "print('locked',flush=True)",
        "sys.stdin.read()",
      ].join("\n"),
    ],
    { stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 },
  );
  let output = "";
  let errors = "";
  let failure: Error | undefined;
  holder.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  holder.stderr.on("data", (chunk) => {
    errors += String(chunk);
  });
  holder.on("error", (error) => {
    failure = error;
  });
  const exited = new Promise<number | null>((done) =>
    holder.once("close", done),
  );
  try {
    await eventually(
      async () => {
        assert(!failure, String(failure));
        assert.equal(holder.exitCode, null, errors);
        assert.equal(holder.signalCode, null, errors);
        return output.trim() === "locked";
      },
      Boolean,
      "external process holds the production mutation lock",
    );
    const evidence = await check();
    holder.stdin.end();
    assert.equal(await exited, 0, errors);
    return evidence;
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await exited;
  }
}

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
  const lockEvidence = await withMutationLock(async () => {
    const before = await lab.readFixture();
    const lockedListing = data<{ items: { path: string[] }[] }>(
      await lab.call({
        method: "menu_list",
        target,
        menu: "Lifecycle",
        depth: 2,
        limit: 10,
      }),
    );
    assert(
      lockedListing.items.some(
        (row) => JSON.stringify(row.path) === JSON.stringify(path),
      ),
    );
    refused(
      await lab.call({ method: "menu_invoke", target, path }),
      "action_busy",
    );
    refused(
      await raise(beforeList.snapshot, beforeList.window.id),
      "action_busy",
    );
    // Pause answers first whatever holds input, so this reply does not depend on lock timing.
    await lab.operatorCommand({ action: "pause" });
    refused(
      await lab.call({ method: "menu_invoke", target, path }),
      "operator_paused",
    );
    refused(
      await raise(beforeList.snapshot, beforeList.window.id),
      "operator_paused",
    );
    await lab.operatorCommand({ action: "resume" });
    refused(
      await raise(beforeList.snapshot, beforeList.window.id),
      "action_busy",
    );
    const after = await lab.readFixture();
    assert.equal(after.menuInvocations, before.menuInvocations);
    assert.deepEqual(
      after.windows,
      before.windows,
      "lock and pause refusals dispatch no native mutation",
    );
    return {
      before,
      after,
      refused: ["menu_invoke", "system_action"],
      pausedRefused: ["menu_invoke", "system_action"],
    };
  });
  await writeFile(
    resolve(lab.privateDirectory, "lock-contention.json"),
    JSON.stringify(lockEvidence, null, 2),
    { mode: 0o600 },
  );
  assert(
    data<{ requiresObservation: boolean }>(
      await raise(beforeList.snapshot, beforeList.window.id),
    ).requiresObservation,
    "menu listing preserves existing lifecycle authority",
  );

  // The dispatched raise retired prior looks. A system snapshot is not an accepted AX look.
  refused(
    await lab.call({ method: "menu_invoke", target, path }),
    "observation_required",
  );
  assert.equal((await lab.readFixture()).menuInvocations, beforeInvocations);
  const observed = data<{ observationId: string }>(
    await lab.call({
      method: "observe",
      target,
      limit: 500,
      maxDepth: 20,
      includeBlockers: false,
      requestWebAccessibility: false,
    }),
  );
  assert(observed.observationId);
  assert.equal(
    (
      await lab.call({
        method: "observation_published",
        observationId: observed.observationId,
      })
    ).ok,
    true,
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
