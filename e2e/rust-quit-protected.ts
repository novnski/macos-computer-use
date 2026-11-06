// VM-only: prove protected-bundle quit and force-quit never reach a fixture process.
// This uses a separately signed stand-in, never a real protected app. The stand-in must not borrow
// the bundle ID of an app with a permanent Dock item: a full run that had used com.apple.finder
// here later read the real, live Finder as not running in the Dock (docs/features/system-ui.md).
// The refusal is one list, so this entry proves the same path; the real Finder's refusal is in
// native-actions case 42.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";
import {
  data,
  eventually,
  refused,
  setup,
} from "./rust-system-lifecycle-helpers.js";
import { signForTests } from "./sign.js";

type Identity = {
  pid: number;
  executable: string;
  processStart: string;
};
const protectedBundle = "com.apple.TextInputMenuAgent";
// setup verifies both the VM flag and hypervisor before launching any fixture.
// Its ordinary artifact name is retained so its exact-path cleanup recognizes the fixture.
const lab = await setup({ bundleId: protectedBundle, expected: 2 });
const evidence: Record<string, unknown> = { protectedBundle, checks: [] };
const checks = evidence.checks as unknown[];
let failure: unknown;
let cleanupFailure: unknown;
// Evidence only; system-ui's Finder check is the oracle. Setup's probe has already launched and
// closed one stand-in, so the first reading shows whether a whole stand-in lifetime changed the row.
const realFinderInDock = async () => {
  const reply = await lab.call({ method: "desktop_read", kind: "dock" });
  if (!reply.ok) return { rows: 0, running: null, error: reply.error?.code };
  const { items } = data<{
    items: { kind?: string; running?: boolean | null; url?: string }[];
  }>(reply);
  const row = items.find(
    (item) =>
      item.kind === "application" &&
      (item.url ?? "").replace(/\/$/, "").endsWith("/Finder.app"),
  );
  return { rows: items.length, running: row?.running ?? null };
};
try {
  const dockAfterProbe = await realFinderInDock();
  const plist = resolve(lab.bundlePath, "Contents/Info.plist");
  assert.equal(
    execFileSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIdentifier", plist],
      {
        encoding: "utf8",
      },
    ).trim(),
    protectedBundle,
  );
  const probe = resolve(lab.privateDirectory, "process-identity-probe");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/CapturePerfProbe.swift",
      "-o",
      probe,
    ],
    {
      cwd: lab.root,
      stdio: "pipe",
      timeout: 30_000,
    },
  );
  signForTests(probe);
  const identity = (pid: number): Identity =>
    JSON.parse(
      execFileSync(probe, [String(pid)], { encoding: "utf8", timeout: 5_000 }),
    ) as Identity;
  execFileSync("open", ["-g", "-n", lab.bundlePath], { timeout: 10_000 });
  const initialState = await eventually(
    lab.readFixture,
    (state) => state.pid > 1,
    "protected stand-in started",
  );
  const pid = initialState.pid;
  const initialIdentity = identity(pid);
  assert.equal(initialIdentity.pid, pid);
  assert.equal(
    realpathSync(initialIdentity.executable),
    realpathSync(lab.binary),
  );
  assert.notEqual(frontmostApp().pid, pid, "stand-in is in the background");
  evidence.identity = initialIdentity;
  evidence.initialState = { pid, quitRequests: initialState.quitRequests };
  for (const force of [false, true]) {
    // Re-read the kernel path and process start before each request: never target another app.
    const beforeIdentity = identity(pid);
    assert.equal(
      realpathSync(beforeIdentity.executable),
      realpathSync(lab.binary),
    );
    assert.equal(beforeIdentity.processStart, initialIdentity.processStart);
    const before = await lab.readFixture();
    assert.equal(before.pid, pid);
    const reply = await lab.call({
      method: "quit_app",
      app: String(pid),
      force,
      timeoutMs: 500,
    });
    refused(reply, "app_protected");
    assert.equal(reply.error?.outcome, "refused");
    await Bun.sleep(300);
    const after = await lab.readFixture();
    const afterIdentity = identity(pid);
    assert.equal(after.pid, pid);
    assert.equal(
      after.quitRequests,
      before.quitRequests,
      "fixture received no quit request",
    );
    assert.equal(
      realpathSync(afterIdentity.executable),
      realpathSync(lab.binary),
    );
    assert.equal(
      afterIdentity.processStart,
      initialIdentity.processStart,
      "the original fixture remains alive",
    );
    checks.push({
      force,
      before: before.quitRequests,
      after: after.quitRequests,
      reply: reply.error,
      identity: afterIdentity,
    });
  }
  evidence.dockFinder = {
    afterProbe: dockAfterProbe,
    whileRunning: await realFinderInDock(),
  };
} catch (error) {
  failure = error;
} finally {
  try {
    await lab.close();
  } catch (error) {
    cleanupFailure = error;
  }
  await writeFile(
    resolve(lab.artifact, "quit-protected-result.json"),
    JSON.stringify(
      {
        ...evidence,
        ok:
          failure === undefined &&
          cleanupFailure === undefined &&
          checks.length === 2,
        failure: failure === undefined ? null : String(failure),
        cleanupFailure:
          cleanupFailure === undefined ? null : String(cleanupFailure),
        receipts: "private/receipts.json",
        cleanup: "private/fixture-cleanup.json",
      },
      null,
      2,
    ),
  );
}
if (failure !== undefined || cleanupFailure !== undefined) {
  throw new AggregateError(
    [failure, cleanupFailure].filter((error) => error !== undefined),
    "protected quit E2E failed",
  );
}
assert.equal(checks.length, 2);
console.log(
  `protected quit E2E passed: ${lab.artifact}/quit-protected-result.json`,
);
