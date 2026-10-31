// Negative real-process admission scenarios, using the same app and SDK fixture as the suite.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  eventually,
  fixtureCall,
  type fixtureController,
  type Row,
  type StartupCase,
  type StartupRun,
} from "./rust-startup-install-wire.js";

type LockOwner = {
  controller: ReturnType<typeof fixtureController>;
  released: boolean;
};
type Harness = {
  helper: string;
  testCase: (name: string) => Promise<StartupCase>;
  start: (test: StartupCase) => Promise<StartupRun>;
  hold: (test: StartupCase) => Promise<{ value: LockOwner; locked: Row }>;
  release: (owner: LockOwner) => Promise<void>;
};
export async function unsafeLockScenarios(h: Harness) {
  const evidence: Row[] = [];
  for (const kind of [
    "mode0644",
    "mode0700",
    "hardlink",
    "symlink",
    "directory",
  ] as const) {
    const test = await h.testCase(`unsafe-${kind}`);
    if (kind === "directory") await mkdir(test.lock, { mode: 0o700 });
    else if (kind === "symlink") {
      const target = resolve(dirname(test.lock), "owned-target");
      await writeFile(target, "", { mode: 0o600, flag: "wx" });
      await symlink(target, test.lock);
    } else {
      await writeFile(test.lock, "", { mode: 0o600, flag: "wx" });
      if (kind === "hardlink")
        await link(test.lock, resolve(dirname(test.lock), "lock-alias"));
      else await chmod(test.lock, kind === "mode0644" ? 0o644 : 0o700);
    }
    const run = await h.start(test);
    run.resume();
    const exited = await run.value.controller.phase("exited");
    assert.equal(exited.exitCode, 78, kind);
    assert.equal(exited.signal, 0);
    assert.equal(existsSync(test.socket), false);
    evidence.push({
      kind,
      exited,
      process: await run.value.controller.finish(),
    });
  }
  return evidence;
}
export async function boundedLockContention(h: Harness) {
  const test = await h.testCase("bounded-flock-contention");
  const owner = await h.hold(test);
  const run = await h.start(test);
  run.resume();
  const lockOpened = await eventually(
    async () =>
      fixtureCall(
        h.helper,
        ["lockfd", String(run.spawned.pid), test.lock],
        test.env,
      ),
    (value) => value.found === true,
    "app reaches bounded flock wait",
  );
  const waitingAt = Date.now();
  const exited = await run.value.controller.phase("exited", 40_000);
  const waitedMs = Date.now() - waitingAt;
  assert.equal(exited.exitCode, 78);
  assert.equal(exited.signal, 0);
  assert(
    waitedMs >= 28_000 && waitedMs <= 40_000,
    `30s app flock wait observed ${waitedMs}ms`,
  );
  assert.equal(existsSync(test.socket), false);
  assert.equal(existsSync(test.receipt), false);
  await h.release(owner.value);
  return {
    lockOpened,
    waitedMs,
    exited,
    scope: "flock contention only; binary hashing is outside this bound",
    process: await run.value.controller.finish(),
  };
}
