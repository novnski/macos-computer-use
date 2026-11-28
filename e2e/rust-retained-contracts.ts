// VM-only native engine E2E: retained action options and lifecycle requests, independent fixture
// state, one-use authority and captured PNG evidence. The harness refuses host execution.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import {
  data,
  eventually,
  refused,
  setup,
} from "./rust-system-lifecycle-helpers.js";

type Observation = {
  observationId: string;
  elements: { id: string; role?: string; title?: string }[];
};
type Result = {
  app: { pid: number };
  observationId?: string;
  expectation?: { result: string };
  effect?: { kind: string; scope?: string; changes?: unknown[] };
  screenshot?: { data: string; mimeType: string; windowId: number };
  screenshotError?: unknown;
  status?: string;
  outcome?: string;
  dispatched?: boolean | null;
  replay?: boolean;
};
// Earlier suites leave their copies of the default fixture registered with LaunchServices. A bundle
// ID lookup can then name another copy than the running process, so this run owns a unique ID.
const lab = await setup({
  bundleId: `dev.novnski.macos-computer-use.fixture.rust-retained-contracts.${process.pid}`,
});
const sessions = fixtureSessions(lab);
const originalFocus = frontmostApp();
const passed: string[] = [];
const results: Record<string, unknown> = {};
const alias = resolve(
  homedir(),
  "Applications",
  `Retained Contracts ${process.pid}.app`,
);
const pass = (name: string) => passed.push(name);
const menu = (observation: Observation) => ({
  method: "observation_menu",
  observationId: observation.observationId,
  path: ["Lifecycle", "Rename Window private-734296"],
});
const observe = async (pid: number) =>
  data<Observation>(
    await lab.call({
      method: "observe",
      target: { kind: "pid", pid },
      limit: 500,
      maxDepth: 20,
      includeBlockers: false,
      requestWebAccessibility: false,
    }),
  );
try {
  await sessions.open(["system-a"]);
  const invalid = await lab.call({
    method: "start_app",
    app: lab.bundlePath,
    open: [resolve(lab.artifact, "missing-file-never-created.txt")],
    placement: "none",
  });
  // A missing absolute path is file_not_found; only a relative path is invalid_input
  // (docs/features/tool-loop-failure-modes-2.md, tool-loop-verification.md 11f).
  refused(invalid, "file_not_found");
  pass("all documents validate before launch");
  assert.equal(existsSync(lab.fixturePath), false, "fixture has not launched");
  const previousPid = frontmostApp().pid;
  assert(previousPid > 0, "previous frontmost PID is available");
  const started = data<Result>(
    await lab.call({
      method: "start_app",
      app: lab.bundlePath,
      placement: "none",
    }),
  );
  const pid = started.app.pid;
  results.started = started;
  await eventually(
    lab.readFixture,
    (state) => state.pid === pid,
    "fixture launch",
  );
  assert.notEqual(pid, previousPid);
  const afterPid = await eventually(
    async () => frontmostApp().pid,
    (current) => current === previousPid,
    "cold start_app preserves the prior frontmost application",
  );
  results.coldLaunchFocus = { previousPid, afterPid, fixturePid: pid };
  pass("absolute app bundle path launches in background");
  const beforeProtectedQuit = (await lab.readFixture()).quitRequests;
  for (const force of [false, true]) {
    refused(
      await lab.call({
        method: "quit_app",
        app: lab.bundleId,
        protectedPids: [pid],
        force,
      }),
      "cannot_quit_self",
    );
    await Bun.sleep(200);
    assert.equal((await lab.readFixture()).quitRequests, beforeProtectedQuit);
    process.kill(pid, 0);
  }
  pass("calling agent PID protection refuses quit before dispatch");
  const beforeReopen = (await lab.readFixture()).reopenRequests;
  const reopened = data<Result>(
    await lab.call({
      method: "start_app",
      app: lab.bundleId,
      placement: "none",
    }),
  );
  assert.equal(reopened.app.pid, pid);
  await eventually(
    lab.readFixture,
    (state) => state.reopenRequests > beforeReopen,
    "existing process received one reopen",
  );
  pass("bundle ID reopens exact existing process");
  await mkdir(resolve(homedir(), "Applications"), { recursive: true });
  await symlink(lab.bundlePath, alias);
  const byName = data<Result>(
    await lab.call({
      method: "start_app",
      app: "rust system lifecycle fixture",
      placement: "none",
    }),
  );
  assert.equal(byName.app.pid, pid);
  pass("installed display name resolves case insensitively");

  let observation = await observe(pid);
  const target = observation.elements.find((element) =>
    element.title?.startsWith("lifecycle-private-title"),
  );
  assert(target, "fixture window has a retained native AX identity");
  const beforeInvalid = (await lab.readFixture()).menuInvocations;
  refused(
    await lab.call({
      method: "action_contract",
      request: menu(observation),
      options: { requireFrontmost: true },
    }),
    "app_not_frontmost",
  );
  assert.equal((await lab.readFixture()).menuInvocations, beforeInvalid);
  pass("foreground batch precondition never leases a background app");
  refused(
    await lab.call({
      method: "action_contract",
      request: menu(observation),
      options: {
        expect: { elementId: target.id, state: "exists", window: {} },
      },
    }),
    "invalid_expectation",
  );
  assert.equal((await lab.readFixture()).menuInvocations, beforeInvalid);
  pass("invalid expectation dispatches nothing and preserves authority");

  const renamed = data<Result>(
    await lab.call(
      {
        method: "action_contract",
        request: menu(observation),
        options: {
          expect: {
            elementId: target.id,
            title: "changed-private-title-menu-734296",
            timeoutMs: 1_000.5,
          },
          effect: "full",
          settleMs: 250.5,
          includeScreenshot: true,
          summary: "Renames the fixture window",
        },
      },
      "system-a",
      20_000,
    ),
  );
  assert.equal(renamed.expectation?.result, "met");
  assert.equal(renamed.effect?.kind, "changed");
  assert.equal(renamed.effect?.scope, "full");
  assert(Array.isArray(renamed.effect?.changes));
  assert(renamed.observationId);
  assert(renamed.screenshot, JSON.stringify(renamed.screenshotError));
  const png = Buffer.from(renamed.screenshot.data, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  await writeFile(resolve(lab.artifact, "retained-action.png"), png);
  results.renamed = {
    ...renamed,
    screenshot: { ...renamed.screenshot, data: undefined },
  };
  pass(
    "element expectation, full effect and paired PNG reflect the native action",
  );
  refused(
    await lab.call({
      method: "action_contract",
      request: menu(observation),
      options: {},
    }),
    "stale_observation",
  );
  pass("wrapped action authority is consumed exactly once");

  observation = await observe(pid);
  const existingWindow = data<Result>(
    await lab.call({
      method: "action_contract",
      request: menu(observation),
      options: { expect: { window: { title: "Twin A" } }, settleMs: 0 },
    }),
  );
  assert.equal(existingWindow.expectation?.result, "unmet");
  pass("existing window cannot satisfy a new-window expectation");
  observation = await observe(pid);
  const existingWaitWindow = data<Result>(
    await lab.call({
      method: "action_contract",
      request: menu(observation),
      options: {
        expect: {
          wait: { kind: "window", event: "created", title: "Twin A" },
          timeoutMs: 0,
        },
        settleMs: 0,
      },
    }),
  );
  assert.equal(existingWaitWindow.expectation?.result, "unmet");
  pass("expect.wait preserves the pre-dispatch window baseline");

  await lab.command("deny-quit");
  const beforeQuit = (await lab.readFixture()).quitRequests;
  const quit = data<Result>(
    await lab.call({
      method: "quit_app",
      app: lab.bundleId,
      timeoutMs: 500,
    }),
  );
  assert.equal(quit.status, "quit_timeout");
  assert.equal(quit.outcome, "unknown");
  assert.equal(quit.replay, false);
  assert.ok(quit.dispatched === true || quit.dispatched === null);
  assert.equal((await lab.readFixture()).quitRequests, beforeQuit + 1);
  results.quit = quit;
  pass("graceful quit honors timeout without retrying the request");
  const forced = data<Result>(
    await lab.call({
      method: "quit_app",
      app: lab.bundleId,
      force: true,
      timeoutMs: 2_000,
    }),
  );
  assert.equal(forced.status, "terminated");
  pass("explicit force quit terminates the exact process");
  assertUserFocusKept(originalFocus, "retained native contracts");
} finally {
  await rm(alias, { force: true });
  await writeFile(
    resolve(lab.artifact, "retained-contracts.json"),
    `${JSON.stringify({ passed, results }, null, 2)}\n`,
  );
  try {
    await sessions.close();
  } finally {
    await lab.close();
  }
}
assert.equal(passed.length, 13);
console.log(`retained native contracts passed: ${lab.artifact}`);
