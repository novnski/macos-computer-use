// Install and repair paths from PR #3 that had no end-to-end coverage (items 14, 18, 19 and 20 of
// docs/features/rust-cli-doctor.md), run by rust-distribution against its real installed worker.
//
// Failure inventory (written before implementation):
// - 14: a rename that fails after the worker stopped leaves the predecessor under its retired
//   name, the journal or stage behind, another build installed, or the worker stopped.
// - 18: with a foreign ~/.local/bin/mcu, install swaps the bundle but leaves the worker stopped,
//   overwrites the foreign file, or reports the swap as not done.
// - 19: repair through a symlinked parent swaps the running bundle with itself or stops the worker.
// - 20: `repair --restart` on the installed bundle ignores --restart or swaps the bundle.
// - Any of them replays a request: the fixture's click count must not move.
//
// The failures are real: an immutable bundle (chflags uchg) makes the first rename fail with
// EPERM, and a dangling link at the destination makes the final rename of the stage fail with
// ENOTDIR, because a directory cannot replace a non-directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import {
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

type Reply = {
  error?: { code: string };
  restarted?: boolean;
  repaired?: string;
  cli?: { action?: string };
};
type Worker = Record<string, unknown>;
export type RecoveryContext = {
  mcu: (
    args: string[],
    expected: number,
    executable: string,
  ) => Promise<unknown>;
  worker: () => Promise<Worker>;
  until: (
    read: () => Promise<Worker>,
    accept: (value: Worker) => boolean,
    label: string,
  ) => Promise<Worker>;
  count: () => Promise<number>;
  destination: string;
  sourceCli: string;
  candidate: string;
  previous: string;
  home: string;
  checks: string[];
  /** Engine build IDs and bundle source build IDs of the two builds. */
  builds: {
    old: { buildId: string; sourceBuildId: string };
    upgraded: { buildId: string; sourceBuildId: string };
  };
};

const sourceBuildId = (app: string) =>
  execFileSync(
    "/usr/bin/plutil",
    [
      "-extract",
      "MacOSComputerUseBuildID",
      "raw",
      resolve(app, "Contents/Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
/** Transaction files an interrupted or refused install could leave next to the destination. */
const leftovers = async (parent: string) =>
  (await readdir(parent)).filter(
    (name) =>
      /^\.macos-computer-use-(stage|retired)-/.test(name) ||
      name === ".macos-computer-use-install.json",
  );

/** Expects the installed worker on the old build with dest=old and rollback=upgraded. */
export async function installedRecovery(context: RecoveryContext) {
  const { mcu, worker, until, count, destination, sourceCli, candidate } =
    context;
  const { old, upgraded } = context.builds;
  const call = (args: string[], expected: number) =>
    mcu(args, expected, sourceCli) as Promise<Reply>;
  const parent = dirname(destination);
  const rollback = resolve(parent, ".macos-computer-use-rollback.app");
  const link = resolve(context.home, ".local/bin/mcu");
  const linkTarget = await readlink(link);
  const clicks = await count();
  assert.equal(sourceBuildId(destination), old.sourceBuildId);
  assert.equal(sourceBuildId(rollback), upgraded.sourceBuildId);

  // 14: the destination cannot move. The predecessor returns to its slot and the worker restarts.
  const stopped = await worker();
  execFileSync("/usr/bin/chflags", ["uchg", destination]);
  let immovable: Reply;
  try {
    immovable = await call(
      ["install", candidate, "--destination", destination],
      1,
    );
  } finally {
    execFileSync("/usr/bin/chflags", ["nouchg", destination]);
  }
  assert.equal(immovable.error?.code, "io_error", JSON.stringify(immovable));
  assert.equal(sourceBuildId(destination), old.sourceBuildId);
  assert.equal(sourceBuildId(rollback), upgraded.sourceBuildId);
  assert.deepEqual(await leftovers(parent), []);
  await until(
    worker,
    (value) => value.buildId === old.buildId && value.pid !== stopped.pid,
    "worker stopped for a failed rename restarts from the restored installation",
  );
  context.checks.push(
    "failed destination rename restores predecessor and journal state and restarts the worker",
  );

  // 18: the bundle swap completes, the worker restarts on the new build, the foreign file stays.
  const before = await worker();
  await rm(link);
  await writeFile(link, "another tool\n");
  const foreign = await call(
    ["install", candidate, "--destination", destination],
    1,
  );
  assert.equal(foreign.error?.code, "unrelated_cli", JSON.stringify(foreign));
  assert.equal(await readFile(link, "utf8"), "another tool\n");
  assert.equal(sourceBuildId(destination), upgraded.sourceBuildId);
  assert.equal(sourceBuildId(rollback), old.sourceBuildId);
  await until(
    worker,
    (value) => value.buildId === upgraded.buildId && value.pid !== before.pid,
    "worker stopped for the swap restarts before the foreign link is reported",
  );
  await rm(link);
  const relinked = await call(["repair", "--destination", destination], 0);
  assert.equal(relinked.cli?.action, "create");
  assert.equal(await readlink(link), linkTarget);
  context.checks.push(
    "foreign CLI link: swap completes, worker restarts, foreign file untouched, repair relinks",
  );

  // 20: repair in place honours --restart without moving the bundle.
  const inode = statSync(destination).ino;
  const running = await worker();
  const restarted = await call(
    ["repair", "--destination", destination, "--restart"],
    0,
  );
  assert.equal(restarted.restarted, true);
  assert.equal(statSync(destination).ino, inode);
  await until(
    worker,
    (value) => value.buildId === running.buildId && value.pid !== running.pid,
    "repair --restart restarts the installed worker",
  );
  context.checks.push(
    "repair --restart on the installed bundle restarts it in place",
  );

  // 19: the same installation spelled through a symlinked parent is repaired in place.
  const linkedParent = resolve(context.home, "Linked Applications");
  await symlink(parent, linkedParent);
  try {
    const spelled = resolve(linkedParent, basename(destination));
    const rollbackInode = statSync(rollback).ino;
    const idle = await worker();
    // The CLI link keeps the caller's spelling, so this repair writes one through the link.
    await rm(link);
    const repaired = await call(["repair", "--destination", spelled], 0);
    assert.equal(repaired.repaired, spelled, JSON.stringify(repaired));
    assert.equal(repaired.restarted, false);
    assert.equal(statSync(destination).ino, inode);
    assert.equal(statSync(rollback).ino, rollbackInode);
    assert.deepEqual(await leftovers(parent), []);
    assert.equal((await worker()).pid, idle.pid);
    assert.equal(await readlink(link), resolve(spelled, "Contents/MacOS/mcu"));
    await rm(link);
    await call(["repair", "--destination", destination], 0);
    assert.equal(await readlink(link), linkTarget);
  } finally {
    await rm(linkedParent);
  }
  context.checks.push(
    "repair through a symlinked parent repairs in place: no swap, no stop",
  );
  assert.equal(await count(), clicks, "recovery paths replayed no input");
}

/** Runs with no worker: a second destination whose final rename fails after the slot moved. */
export async function stagedRecovery(context: RecoveryContext) {
  const { sourceCli, candidate, previous } = context;
  const { old, upgraded } = context.builds;
  const call = (args: string[], expected: number) =>
    context.mcu(args, expected, sourceCli) as Promise<Reply>;
  const parent = resolve(context.home, "Second Applications");
  const destination = resolve(parent, "macOS Computer Use Worker.app");
  const rollback = resolve(parent, ".macos-computer-use-rollback.app");
  const moved = resolve(parent, "Moved Aside.app");
  await context.mcu(
    ["install", previous, "--destination", destination],
    0,
    resolve(previous, "Contents/MacOS/mcu"),
  );
  await call(["install", candidate, "--destination", destination], 0);
  assert.equal(sourceBuildId(rollback), old.sourceBuildId);
  await rename(destination, moved);
  await symlink(resolve(parent, "missing.app"), destination);
  try {
    const refused = await call(
      ["install", candidate, "--destination", destination],
      1,
    );
    assert.equal(refused.error?.code, "io_error", JSON.stringify(refused));
    assert.equal(sourceBuildId(rollback), old.sourceBuildId);
    assert.ok(lstatSync(destination).isSymbolicLink());
    assert.equal(await readlink(destination), resolve(parent, "missing.app"));
    assert.deepEqual(await leftovers(parent), []);
  } finally {
    await rm(destination, { force: true });
    await rename(moved, destination);
  }
  assert.equal(sourceBuildId(destination), upgraded.sourceBuildId);
  await call(["uninstall", "--destination", destination], 0);
  context.checks.push(
    "failed final rename restores the moved predecessor slot and removes the journal",
  );
}
