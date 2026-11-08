// Ordered blockers scenario phase 1; the entry owns cleanup and artifacts.

import { writeFile } from "node:fs/promises";
import type { Blocker, Observation } from "./blockers.js";
import { scenario1 } from "./blockers-case-01-app-modal-alert-nsalert-runmodal.js";
import { scenario2 } from "./blockers-case-02-alert-sheet.js";
import { scenario3 } from "./blockers-case-03-document-sheet.js";
import { scenario4 } from "./blockers-case-04-open-panel-nsopenpanel-runmodal.js";
import { scenario5 } from "./blockers-case-05-settings-like-file-chooser.js";
import { scenario6 } from "./blockers-case-06-save-sheet.js";
import { scenario7 } from "./blockers-case-07-ax-modal-stand-in-window.js";
import { scenario8 } from "./blockers-case-08-custom-modal-window-nsapp-runmodal.js";
import { frontmostApp, launchInBackground } from "./focus-guard.js";
export async function phase1(suiteContext: {
  client: typeof import("./blockers.js").client;
  check: typeof import("./blockers.js").check;
  call: typeof import("./blockers.js").call;
  frontBefore: typeof import("./blockers.js").frontBefore;
  userFront: typeof import("./blockers.js").userFront;
  fixture: typeof import("./blockers.js").fixture;
  fixtureApp: typeof import("./blockers.js").fixtureApp;
  statePath: typeof import("./blockers.js").statePath;
  dir: typeof import("./blockers.js").dir;
  state: typeof import("./blockers.js").state;
  fixturePid: typeof import("./blockers.js").fixturePid;
  opportunistic: typeof import("./blockers.js").opportunistic;
  skipped: typeof import("./blockers.js").skipped;
  until: typeof import("./blockers.js").until;
  observe: typeof import("./blockers.js").observe;
  windowOrder: typeof import("./blockers.js").windowOrder;
  blockers: typeof import("./blockers.js").blockers;
  fixtureId: typeof import("./blockers.js").fixtureId;
  own: typeof import("./blockers.js").own;
  foregroundOnly: typeof import("./blockers.js").foregroundOnly;
  present: typeof import("./blockers.js").present;
  clickElement: typeof import("./blockers.js").clickElement;
  clickPoint: typeof import("./blockers.js").clickPoint;
  sleep: typeof import("./blockers.js").sleep;
  scenario: typeof import("./blockers.js").scenario;
  steps: typeof import("./blockers.js").steps;
  button: typeof import("./blockers.js").button;
  command: typeof import("./blockers.js").command;
  settingsLike: typeof import("./blockers.js").settingsLike;
  foreground: typeof import("./blockers.js").foreground;
  guardRun: typeof import("./blockers.js").guardRun;
  guardApp: typeof import("./blockers.js").guardApp;
  guardPath: typeof import("./blockers.js").guardPath;
  guardState: typeof import("./blockers.js").guardState;
  guardPid: typeof import("./blockers.js").guardPid;
  guardId: typeof import("./blockers.js").guardId;
}) {
  const {
    client,
    check,
    call,
    fixtureApp,
    statePath,
    dir,
    state,
    opportunistic,
    skipped,
    until,
    observe,
    windowOrder,
    blockers,
    fixtureId,
    own,
    foregroundOnly,
    present,
    clickElement,
    clickPoint,
    sleep,
    scenario,
    steps,
    button,
    command,
    settingsLike,
    foreground,
    guardApp,
    guardPath,
    guardState,
    guardId,
  } = suiteContext;

  const tools = await client.listTools();
  const blockerTool = tools.tools.find(
    (tool) => tool.name === "macos_blockers",
  );
  const observeTool = tools.tools.find((tool) => tool.name === "macos_observe");
  check(
    "discovery: macos_blockers is listed and read-only",
    blockerTool?.annotations?.readOnlyHint === true,
  );
  check(
    "discovery: macos_observe accepts includeBlockers",
    JSON.stringify(observeTool?.inputSchema ?? {}).includes("includeBlockers"),
  );
  const permissions = (await call("macos_permissions")).data ?? {};
  if (permissions.accessibility !== true)
    throw new Error(
      "Accessibility permission required; UI verification blocked",
    );
  suiteContext.frontBefore = frontmostApp();
  suiteContext.userFront = suiteContext.frontBefore;
  suiteContext.fixture = await launchInBackground(
    fixtureApp,
    [statePath, dir],
    async () => (await state()).pid,
  );
  suiteContext.fixturePid = suiteContext.fixture.pid;
  const placement = (await state()) as unknown as {
    screen?: string;
    avoidsPointer?: boolean;
    screens?: number;
  };
  opportunistic.fixtureScreen = placement;
  if ((placement.screens ?? 2) > 1)
    check(
      "placement: fixture windows are on a display without the pointer",
      placement.avoidsPointer === true,
      placement,
    );
  else
    skipped.push({
      name: "placement: fixture windows are on a display without the pointer",
      reason: "only one display is connected",
    });
  await until(
    () => observe().catch(() => ({ elements: [] }) as unknown as Observation),
    (value) => value.elements.some((item) => item.title === "Main Action"),
    "fixture accessibility ready",
  );

  // Read-only enumeration must not raise, focus or reorder anything.
  const orderBefore = windowOrder();
  const system = await blockers();
  const baseline = await blockers(fixtureId);
  const orderAfter = windowOrder();
  const common = orderBefore.windows
    .filter((item) => orderAfter.windows.some((other) => other.id === item.id))
    .map((item) => item.id);
  const afterCommon = orderAfter.windows
    .filter((item) => common.includes(item.id))
    .map((item) => item.id);
  check(
    "read-only: frontmost app unchanged by enumeration",
    orderBefore.frontmostPid === orderAfter.frontmostPid,
    { before: orderBefore.frontmostPid, after: orderAfter.frontmostPid },
  );
  check(
    "read-only: on-screen window order unchanged by enumeration",
    JSON.stringify(common) === JSON.stringify(afterCommon),
    { windows: common.length },
  );
  check(
    "baseline: fixture has no blockers",
    own(baseline.blockers).length === 0 && baseline.blocked === false,
    baseline,
  );
  opportunistic.systemBlockersOnScreen = system.blockers;
  check(
    "system UI already on screen is protected and not dismissable",
    system.blockers.every(
      (item) =>
        item.protected &&
        !item.agentMayDismiss &&
        item.kind.startsWith("system_"),
    ),
    system.blockers.map((item) => ({
      kind: item.kind,
      owner: item.ownerBundleId,
      title: item.title,
      buttons: item.buttons,
    })),
  );

  await foregroundOnly("app-modal alert (NSAlert.runModal)", async () =>
    scenario1({
      present,
      check,
      observe,
      own,
      call,
      fixtureId,
      state,
      clickElement,
      clickPoint,
      sleep,
      until,
    }),
  );

  await scenario("alert sheet", async () =>
    scenario2({
      present,
      check,
      state,
      clickElement,
      until,
      client,
      fixtureId,
      steps,
    }),
  );

  await scenario("document sheet", async () =>
    scenario3({ present, check, observe, button, call, until, state }),
  );

  await foregroundOnly("open panel (NSOpenPanel.runModal)", async () =>
    scenario4({
      present,
      check,
      clickElement,
      call,
      fixtureId,
      own,
      until,
      state,
    }),
  );

  // Login Items' "+" in System Settings: a file chooser sheet, and its Go to Folder sheet (⌘⇧G),
  // which was refused as a permission decision (smoke-1 on 6f91869, 92ee67c9).
  await foregroundOnly("Settings-like file chooser", async () =>
    scenario5({
      command,
      until,
      state,
      own,
      blockers,
      fixtureId,
      settingsLike,
      check,
      call,
      button,
      clickElement,
    }),
  );

  await scenario("save sheet", async () =>
    scenario6({ present, call, fixtureId, check, clickElement, until, state }),
  );

  await scenario("AX-modal stand-in window", async () =>
    scenario7({
      present,
      check,
      observe,
      own,
      state,
      clickElement,
      clickPoint,
      sleep,
      until,
    }),
  );

  await foregroundOnly("custom modal window (NSApp.runModal)", async () =>
    scenario8({ present, check, clickElement, until, state }),
  );

  // Real system agents: refusal happens while resolving the process, before any monitor,
  // capture, activation or event. Nothing is shown or clicked.
  for (const agent of [
    "com.apple.coreservices.uiagent",
    "com.apple.UserNotificationCenter",
  ]) {
    const observed = await call("macos_observe", { app: agent });
    if (observed.error?.code === "app_not_running") {
      check(`system agent ${agent}: not running (skipped)`, true);
      continue;
    }
    check(
      `system agent ${agent}: observe refused`,
      observed.error?.code === "security_dialog_protected",
      observed.error,
    );
    // Same resolve() guard as observe; only sent when activation requests are allowed.
    if (foreground) {
      const activated = await call("macos_activate_app", { app: agent });
      check(
        `system agent ${agent}: activation refused`,
        activated.error?.code === "security_dialog_protected",
        activated.error,
      );
    } else
      skipped.push({
        name: `system agent ${agent}: activation refused`,
        reason: "sends an activation request; foreground-only",
      });
    const report = await call("macos_blockers", { app: agent });
    check(
      `system agent ${agent}: read-only report allowed`,
      report.ok,
      report.error,
    );
  }

  // Stand-in protected dialog above the target.
  suiteContext.guardRun = await launchInBackground(
    guardApp,
    [guardPath, dir, "guard"],
    async () => (await guardState()).pid,
  );
  suiteContext.guardPid = suiteContext.guardRun.pid;
  const ready = await observe();
  const mainNumber = (await state()).mainWindowNumber;
  const main = ready.windows.find((item) => item.windowId === mainNumber);
  if (!main) throw new Error("main window not observed");
  const rect = {
    x: main.bounds.X + 300,
    y: main.bounds.Y + 200,
    width: 220,
    height: 140,
  };
  await writeFile(
    `${guardPath}.cmd`,
    `place ${rect.x} ${rect.y} ${rect.width} ${rect.height}`,
  );
  await until(guardState, (value) => value.placed === true, "guard placed");
  const guarded = await until(
    () => blockers(fixtureId),
    (value) => value.blockers.some((item) => item.ownerBundleId === guardId),
    "guard detected",
  );
  const entry = guarded.blockers.find(
    (item) => item.ownerBundleId === guardId,
  ) as Blocker;
  check(
    "protected stand-in: reported as system_security, not dismissable, blocking",
    entry.kind === "system_security" &&
      entry.protected &&
      !entry.agentMayDismiss &&
      entry.blocksTarget &&
      entry.reason === "covers_target_window",
    entry,
  );
  // The Rust engine reads a protected process only through WindowServer metadata, never its AX
  // controls (docs/rust-migration/observation-blockers.md, RM-024C2B1): the title comes from the
  // window list, and the row says its contents were not read.
  check(
    "protected stand-in: title from the window list, controls never AX-read",
    entry.title === "Guard Dialog" &&
      (entry as { readable?: boolean }).readable === false &&
      entry.buttons.length === 0,
    entry,
  );
  const before = { fixture: await state(), guard: await guardState() };
  const covered = await clickPoint(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2,
  );
  return { rect, before, covered };
}
