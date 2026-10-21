// VM-only native fixture coverage over the production engine socket schemas.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  readFile,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";
import { verifyRm044Transport } from "./rust-rm044-transport.js";
import { verifyRetainedCategoryPolicy } from "./rust-system-category-policy.js";
import {
  actionWireProbe,
  data,
  eventually,
  expectedSystemScenarios,
  refused,
  type Snapshot,
  setup,
} from "./rust-system-lifecycle-helpers.js";
import { verifySystemMenuIntegration } from "./rust-system-menu-integration.js";
import { recordSystemIdentity } from "./rust-system-native-lookup.js";
import { verifySystemPassiveReads } from "./rust-system-passive.js";
import { verifySystemPredispatchCancellation } from "./rust-system-predispatch.js";

type ActionResult = {
  confirmed: boolean;
  status: string;
  requiresObservation: boolean;
  app: { pid: number } | null;
};
const lab = await setup();
const passed: string[] = [];
const pass = (name: string) => {
  passed.push(name);
  console.log(`PASS ${name}`);
};
const wireProbe = actionWireProbe(lab);
const read = async (pid: number) =>
  data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "app",
      target: { kind: "pid", pid },
    }),
  );
const act = wireProbe.act;
const authority = async (pid: number) => {
  const snapshot = await read(pid);
  assert.equal(snapshot.truncated, false);
  assert(snapshot.observationId, "complete quiet read issues authority");
  return snapshot;
};
const main = (snapshot: Snapshot) => {
  const window = snapshot.windows.find(
    (row) =>
      row.title.startsWith("lifecycle-private-title") ||
      row.title.startsWith("changed-private-title"),
  );
  assert(window?.actionable, "unique standard fixture window is actionable");
  return window;
};

let pid = 0;
let failed = false;
let failure: unknown;
let cleanupFailure: unknown;
const geometryEvidence: Record<string, unknown> = {};
try {
  const topology = data<Snapshot>(
    await lab.call({ method: "system_read", kind: "topology" }),
  );
  assert(topology.displays.length > 0);
  assert.equal(topology.observationId, null);
  for (const unsupported of [
    "system_ui",
    "menu_extras",
    "notifications",
    "dock",
    "window_close",
    "discard_changes",
    "force_quit",
    "document_open",
    "app_reopen",
  ])
    assert(topology.unsupported.includes(unsupported));
  pass("bounded public topology and explicit unsupported parity");

  const redirected = resolve(lab.artifact, "Redirected.app");
  await symlink(lab.bundlePath, redirected);
  refused(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: redirected,
    }),
    "invalid_input",
  );
  const changedPlan = data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
    }),
  );
  const infoPath = resolve(lab.bundlePath, "Contents/Info.plist");
  const infoMetadata = await stat(infoPath);
  await utimes(
    infoPath,
    infoMetadata.atime,
    new Date(infoMetadata.mtimeMs + 2000),
  );
  refused(await act(changedPlan.observationId, "start"), "element_changed");
  await utimes(infoPath, infoMetadata.atime, infoMetadata.mtime);
  pass("redirected launch paths and changed bundle metadata refuse dispatch");

  const modePlan = data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
    }),
  );
  const executableMetadata = await stat(lab.binary);
  try {
    await chmod(lab.binary, (executableMetadata.mode & 0o777) ^ 0o200);
    refused(await act(modePlan.observationId, "start"), "element_changed");
  } finally {
    await chmod(lab.binary, executableMetadata.mode & 0o777);
  }
  const info = await readFile(infoPath, "utf8");
  try {
    await writeFile(
      infoPath,
      info.replace("</dict>", "<key>LSUIElement</key><true/></dict>"),
    );
    refused(
      await lab.call({
        method: "system_read",
        kind: "launch",
        bundlePath: lab.bundlePath,
      }),
      "security_dialog_protected",
    );
  } finally {
    await writeFile(infoPath, info);
  }
  refused(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
      documentPath: "/tmp/never-open.txt",
    }),
    "invalid_engine_frame",
  );
  pass(
    "launch mode changes, background bundles and document paths refuse dispatch",
  );

  const before = frontmostApp();
  const plan = data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
    }),
  );
  assert(plan.observationId);
  await wireProbe.rejectExtra(
    plan.observationId,
    "start",
    {},
    { documentPath: "/tmp/never-open.txt" },
  );
  await wireProbe.rejectExtra(
    plan.observationId,
    "start",
    {},
    { windowId: "unused" },
  );
  const started = data<ActionResult>(await act(plan.observationId, "start"));
  assert(started.confirmed && started.requiresObservation && started.app);
  pid = started.app.pid;
  await eventually(
    async () => lab.readFixture().catch(() => null),
    (state) => state?.pid === pid && state.windows.length === 4,
    "fixture launched and exposed windows",
  );
  await eventually(
    async () => frontmostApp().pid,
    (value) => value === before.pid,
    "background launch preserves prior focus",
  );
  refused(await act(plan.observationId, "start"), "stale_observation");
  pass("observed exact bundle starts once in background");

  const instance = (await lab.readFixture()).instance;
  refused(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
    }),
    "invalid_input",
  );
  assert.equal((await lab.readFixture()).reopenRequests, 0);
  const wire = await authority(pid);
  await wireProbe.rejectWindowExtras(wire, main(wire));
  pass("already-running launch target never receives a reopen event");
  await verifyRetainedCategoryPolicy(lab, pid);

  const independent = await authority(pid);
  const other = data<Snapshot>(
    await lab.call(
      { method: "system_read", kind: "app", target: { kind: "pid", pid } },
      "system-b",
    ),
  );
  assert(
    data<ActionResult>(
      await act(independent.observationId, "raise", {
        windowId: main(independent).id,
      }),
    ).requiresObservation,
  );
  assert(
    data<ActionResult>(
      await act(
        other.observationId,
        "raise",
        { windowId: main(other).id },
        "system-b",
      ),
    ).requiresObservation,
  );
  pass(
    "fresh observation in another session preserves each session's authority",
  );

  const snapshot = await authority(pid);
  assert.equal(snapshot.windows.length, 4);
  for (const title of ["Twin A", "Twin B"])
    assert.equal(
      snapshot.windows.find((row) => row.title === title)?.actionable,
      false,
    );
  refused(
    await act(snapshot.observationId, "raise", {
      windowId: snapshot.windows.find((row) => row.title === "Twin A")?.id,
    }),
    "element_not_observed",
  );
  refused(
    await act(
      snapshot.observationId,
      "raise",
      { windowId: main(snapshot).id },
      "system-b",
    ),
    "stale_observation",
  );
  pass("ambiguous twins and cross-session authorities are refused");

  const beforeMove = (await lab.readFixture()).windows[0];
  geometryEvidence.moveBefore = beforeMove;
  const moved = data<ActionResult>(
    await act(snapshot.observationId, "move", {
      windowId: main(snapshot).id,
      x: main(snapshot).bounds.X + 15,
      y: main(snapshot).bounds.Y + 15,
    }),
  );
  assert(moved.confirmed);
  refused(
    await act(snapshot.observationId, "move", {
      windowId: main(snapshot).id,
      x: 90,
      y: 90,
    }),
    "stale_observation",
  );
  await eventually(
    async () => {
      const state = await lab.readFixture();
      geometryEvidence.moveAfter = state.windows[0];
      return state;
    },
    (state) =>
      Math.abs((state.windows[0]?.x ?? NaN) - (main(snapshot).bounds.X + 15)) <
        1 &&
      Math.abs((state.windows[0]?.y ?? NaN) - (main(snapshot).bounds.Y + 15)) <
        1 &&
      Math.abs((state.windows[0]?.width ?? NaN) - beforeMove.width) < 1 &&
      Math.abs((state.windows[0]?.height ?? NaN) - beforeMove.height) < 1,
    "fixture confirms move X/Y and unchanged width/height",
  );
  pass("exact window move confirms native state and consumes authority");

  const resize = await authority(pid);
  const beforeResize = (await lab.readFixture()).windows[0];
  geometryEvidence.resizeBefore = beforeResize;
  const resized = data<ActionResult>(
    await act(resize.observationId, "resize", {
      windowId: main(resize).id,
      width: main(resize).bounds.Width + 20,
      height: main(resize).bounds.Height + 20,
    }),
  );
  assert(resized.confirmed);
  await eventually(
    async () => {
      const state = await lab.readFixture();
      geometryEvidence.resizeAfter = state.windows[0];
      return state;
    },
    (state) =>
      Math.abs(
        (state.windows[0]?.width ?? NaN) - (main(resize).bounds.Width + 20),
      ) < 1 &&
      Math.abs(
        (state.windows[0]?.height ?? NaN) - (main(resize).bounds.Height + 20),
      ) < 1 &&
      Math.abs((state.windows[0]?.x ?? NaN) - beforeResize.x) < 1 &&
      Math.abs((state.windows[0]?.y ?? NaN) - beforeResize.y) < 1,
    "fixture confirms resize width/height and unchanged X/Y",
  );
  pass("exact window resize confirms native state");

  const geometry = await authority(pid);
  refused(
    await act(geometry.observationId, "move", {
      windowId: main(geometry).id,
      x: -1_000_000,
      y: 0,
    }),
    "invalid_input",
  );
  refused(
    await act(geometry.observationId, "resize", {
      windowId: main(geometry).id,
      width: -1,
      height: 100,
    }),
    "invalid_input",
  );
  const fixed = geometry.windows.find((row) => row.title === "Fixed");
  assert(fixed);
  refused(
    await act(geometry.observationId, "resize", {
      windowId: fixed.id,
      width: 500,
      height: 500,
    }),
    "unsupported_action",
  );
  pass("invalid/offscreen geometry and fixed resize refuse before consumption");

  const renamed = await authority(pid);
  await lab.command("rename");
  refused(
    await act(renamed.observationId, "raise", { windowId: main(renamed).id }),
    "element_changed",
  );
  pass("changed title invalidates the exact observed window");

  await verifySystemMenuIntegration(lab, pid, before.pid);
  pass("menu and lifecycle authority coexist across a native window change");
  await verifyRm044Transport(lab, pid);
  pass("native menu and lifecycle transport cancellation and lost handoffs");

  await verifySystemPassiveReads(lab, pid);
  pass(
    "native AX cancellation/deadline retires waits and releases the mutation lock",
  );

  const activation = await authority(pid);
  refused(
    await act(activation.observationId, "activate"),
    "foreground_blocked_by_policy",
  );
  await lab.operatorCommand({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 0,
  });
  await verifySystemPredispatchCancellation(lab, pid);
  // Cancellation reads require fresh activation authority.
  const activationAfterCancellation = await authority(pid);
  const activated = data<ActionResult>(
    await recordSystemIdentity(lab, () =>
      act(activationAfterCancellation.observationId, "activate"),
    ),
  );
  assert(activated.confirmed);
  await eventually(
    lab.readFixture,
    (state) => state.active,
    "activation has actual app focus",
  );
  pass("activation requires operator policy and native fixture reports active");
  const operator = data<{
    focusGuard: {
      targets: { pid: number; allowedRemainingMs: number; inFlight: number }[];
    };
  }>(
    await lab.call({
      method: "operator_status",
      session_id: "system-a",
      target_key: null,
    }),
  );
  assert.equal(
    operator.focusGuard.targets.find((target) => target.pid === pid)
      ?.allowedRemainingMs,
    0,
  );
  assert.equal(
    operator.focusGuard.targets.find((target) => target.pid === pid)?.inFlight,
    0,
  );
  pass(
    "explicit activation leaves no foreground lease for later background actions",
  );

  const paused = await authority(pid);
  await lab.operatorCommand({ action: "pause" });
  refused(
    await act(paused.observationId, "raise", { windowId: main(paused).id }),
    "operator_paused",
  );
  await lab.operatorCommand({ action: "resume" });
  assert(
    data<ActionResult>(
      await act(paused.observationId, "raise", { windowId: main(paused).id }),
    ).requiresObservation,
  );
  pass("operator pause refuses without consuming authority");

  const interrupted = await authority(pid);
  execFileSync(lab.injector, [String(pid)]);
  const interruption = await act(interrupted.observationId, "raise", {
    windowId: main(interrupted).id,
  });
  assert.equal(interruption.ok, false);
  assert(
    [
      "user_interaction_active",
      "user_intervention_requires_observation",
    ].includes(interruption.error?.code ?? ""),
  );
  await eventually(
    async () => read(pid),
    (state) => Boolean(state.observationId),
    "intervention quiets and requires fresh observation",
  );
  pass("external input invalidates earlier lifecycle/window authority");

  const protectedReply = await lab.call({
    method: "system_read",
    kind: "app",
    target: { kind: "query", query: "com.apple.dock" },
  });
  refused(protectedReply, "security_dialog_protected");
  for (const action of ["close", "discard_changes", "force_quit", "reopen"]) {
    refused(
      await lab.call({
        method: "system_action",
        observationId: "unused",
        action,
      }),
      "invalid_engine_frame",
    );
  }
  pass("system UI and close/discard operations remain refused");

  await lab.command("defer-quit");
  const pendingQuitCount = (await lab.readFixture()).quitRequests;
  const cancelledQuit = await authority(pid);
  const cancelled = await lab.call(
    {
      method: "system_action",
      observationId: cancelledQuit.observationId,
      action: "quit",
    },
    "system-a",
    10_000,
    async () => {
      await eventually(
        lab.readFixture,
        (state) => state.quitRequests === pendingQuitCount + 1,
        "quit reached native application before cancellation",
      );
    },
  );
  refused(cancelled, "system_action_outcome_unknown");
  assert.equal(cancelled.error?.outcome, "unknown");
  assert.equal((await lab.readFixture()).quitRequests, pendingQuitCount + 1);
  refused(await act(cancelledQuit.observationId, "quit"), "stale_observation");
  await lab.command("cancel-quit");
  pass(
    "cancellation after native quit dispatch reports unknown without replay",
  );

  await lab.command("defer-quit");
  const timeoutCount = (await lab.readFixture()).quitRequests;
  const timeoutQuit = await authority(pid);
  const timedOut = await lab.call(
    {
      method: "system_action",
      observationId: timeoutQuit.observationId,
      action: "quit",
    },
    "system-a",
    700,
  );
  refused(timedOut, "system_action_outcome_unknown");
  assert.equal(timedOut.error?.outcome, "unknown");
  assert.equal((await lab.readFixture()).quitRequests, timeoutCount + 1);
  refused(await act(timeoutQuit.observationId, "quit"), "stale_observation");
  await lab.command("cancel-quit");
  pass(
    "timeout after native quit dispatch reports unknown without a second request",
  );

  await lab.command("deny-quit");
  const deniedCount = (await lab.readFixture()).quitRequests;
  const deny = await authority(pid);
  const denied = data<ActionResult>(await act(deny.observationId, "quit"));
  assert.equal(denied.confirmed, false);
  assert.equal((await lab.readFixture()).quitRequests, deniedCount + 1);
  refused(await act(deny.observationId, "quit"), "stale_observation");
  await lab.command("allow-quit");
  const staleProcess = data<Snapshot>(
    await lab.call(
      { method: "system_read", kind: "app", target: { kind: "pid", pid } },
      "system-b",
    ),
  );
  const quit = await authority(pid);
  const exited = data<ActionResult>(await act(quit.observationId, "quit"));
  assert(exited.confirmed);
  assert.equal(
    exited.app,
    null,
    "confirmed quit must not report a reused or terminated app as current",
  );
  pass("quit is requested once; refusal never becomes force quit or discard");

  const relaunchPlan = data<Snapshot>(
    await lab.call({
      method: "system_read",
      kind: "launch",
      bundlePath: lab.bundlePath,
    }),
  );
  const relaunched = data<ActionResult>(
    await act(relaunchPlan.observationId, "start"),
  );
  assert(relaunched.confirmed && relaunched.app);
  pid = relaunched.app.pid;
  await eventually(
    lab.readFixture,
    (state) => state.pid === pid && state.instance !== instance,
    "relaunch creates a new native application instance",
  );
  const oldProcess = await act(
    staleProcess.observationId,
    "quit",
    {},
    "system-b",
  );
  assert.equal(oldProcess.ok, false);
  assert(
    ["application_not_found", "element_changed"].includes(
      oldProcess.error?.code ?? "",
    ),
    JSON.stringify(oldProcess),
  );
  assert.equal((await lab.readFixture()).quitRequests, 0);
  assert.equal((await lab.readFixture()).reopenRequests, 0);
  pass(
    "relaunch creates a new instance and old process authority cannot quit it",
  );

  const stale = await act(quit.observationId, "activate");
  refused(stale, "stale_observation");
  wireProbe.assertAllVariants();
  const trace = await readFile(lab.trace, "utf8");
  for (const secret of [
    "lifecycle-private-title-935721",
    "changed-private-title-620174",
    "changed-private-title-menu-734296",
    "Rename Window private-734296",
    lab.bundlePath,
    lab.binary,
  ])
    assert(
      !trace.includes(secret),
      "telemetry contains no native content or launch paths",
    );
  pass("telemetry excludes titles, launch paths and executable paths");
} catch (error) {
  failed = true;
  failure = error;
} finally {
  try {
    await lab.close();
  } catch (error) {
    failed = true;
    cleanupFailure = error;
  }
  await writeFile(
    resolve(lab.privateDirectory, "geometry.json"),
    JSON.stringify(geometryEvidence, null, 2),
  );
  await wireProbe.persist();
  await writeFile(
    resolve(lab.artifact, "summary.json"),
    JSON.stringify(
      {
        suite: "rust-system-lifecycle",
        passed,
        count: passed.length,
        expected: expectedSystemScenarios,
        ok: !failed && passed.length === expectedSystemScenarios,
        error: failure === undefined ? null : String(failure),
        cleanupError:
          cleanupFailure === undefined ? null : String(cleanupFailure),
        unproven: [
          "cancellation during final launch filesystem validation",
          "cancellation during final synchronous Activate/Quit revalidation",
          "independent settled Workspace/AX activation stability",
        ],
        nativeFixture: true,
        transport: "production engine socket",
        privateEvidence: "private/receipts.json",
        geometryEvidence: "private/geometry.json",
        passiveEvidence: "private/passive-ax.json",
        predispatchEvidence: "private/predispatch-cancel.json",
        actionWireEvidence: "private/action-wire.json",
        fixtureCleanupEvidence: "private/fixture-cleanup.json",
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupFailure) throw cleanupFailure;
assert.equal(passed.length, expectedSystemScenarios);
console.log(
  `PASS rust-system-lifecycle ${passed.length} scenarios; artifact ${lab.artifact}`,
);
