// Ordered native-actions scenario phase 1; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { productRuntime } from "../scripts/product-entrypoints.js";
import { launchInBackground } from "./focus-guard.js";
import { scenario1 } from "./native-actions-case-01-scenario.js";
import { scenario2 } from "./native-actions-case-02-a-key-the-user-changes-during-the-suspension-is-preserved.js";
import { scenario3 } from "./native-actions-case-03-worker-killed-mid-type-the-owner-restores-the-settings.js";
import { scenario4 } from "./native-actions-case-04-worker-and-owner-killed-the-next-worker-launch-restores-from-the.js";
import { scenario5 } from "./native-actions-case-05-replace-refuses-a-non-empty-field-and-returns-its-text.js";
import { scenario6 } from "./native-actions-case-06-replace-with-overwrite-returns-the-previous-text.js";
import { scenario7 } from "./native-actions-case-07-replace-on-an-empty-field-needs-no-overwrite.js";
import { scenario8 } from "./native-actions-case-08-a-tab-typed-into-a-one-line-field-moves-on-to-the-next-field.js";
import { scenario9 } from "./native-actions-case-09-text-never-follows-a-tab-into-a-secure-field.js";
import { scenario10 } from "./native-actions-case-10-text-never-follows-a-tab-into-a-checkbox.js";
import { scenario11 } from "./native-actions-case-11-a-20-cell-row-typed-with-tabs-fills-every-cell-quickly.js";
import { scenario12 } from "./native-actions-case-12-text-stops-after-a-tab-that-does-not-move-focus.js";
import { scenario13 } from "./native-actions-case-13-a-line-break-before-the-end-of-the-text-into-a-one-line-field-is.js";
import { scenario14 } from "./native-actions-case-14-replace-returns-at-most-500-characters-of-long-content.js";
import { scenario15 } from "./native-actions-case-15-replace-in-a-webkit-textarea.js";
import { scenario16 } from "./native-actions-case-16-replace-never-touches-a-secure-field.js";
import { scenario17 } from "./native-actions-case-17-press-key-target-focused-reaches-a-canvas.js";
import { scenario18 } from "./native-actions-case-18-type-text-target-focused-types-keys-into-a-canvas.js";
import { scenario19 } from "./native-actions-case-19-click-target-focused-presses-the-focused-canvas.js";
import { scenario20 } from "./native-actions-case-20-a-click-on-an-element-that-refuses-axpress-lands-with-the-pointe.js";
import { scenario21 } from "./native-actions-case-21-scenario.js";
import { scenario22 } from "./native-actions-case-22-drag-follows-a-multi-point-path.js";
import { scenario23 } from "./native-actions-case-23-drag-path-validation.js";
import { scenario24 } from "./native-actions-case-24-a-point-refused-outside-the-app-names-the-screen-point-its-scree.js";
import { replacementAuthority } from "./native-actions-replacement-authority.js";
export async function phase1(suiteContext: {
  writeFixturePreferences: typeof import("./native-actions.js").writeFixturePreferences;
  client: typeof import("./native-actions.js").client;
  transport: typeof import("./native-actions.js").transport;
  ok: typeof import("./native-actions.js").ok;
  blocked: typeof import("./native-actions.js").blocked;
  fixture: typeof import("./native-actions.js").fixture;
  fixtureApp: typeof import("./native-actions.js").fixtureApp;
  workerApp: typeof import("./native-actions.js").workerApp;
  statePath: typeof import("./native-actions.js").statePath;
  state: typeof import("./native-actions.js").state;
  until: typeof import("./native-actions.js").until;
  focusKept: typeof import("./native-actions.js").focusKept;
  baseline: typeof import("./native-actions.js").baseline;
  prior: typeof import("./native-actions.js").prior;
  checks: typeof import("./native-actions.js").checks;
  check: typeof import("./native-actions.js").check;
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  calls: typeof import("./native-actions.js").calls;
  connectIndependent: typeof import("./native-actions.js").connectIndependent;
  probeText: typeof import("./native-actions.js").probeText;
  fieldValue: typeof import("./native-actions.js").fieldValue;
  classify: typeof import("./native-actions.js").classify;
  domainState: typeof import("./native-actions.js").domainState;
  substitutionTable: typeof import("./native-actions.js").substitutionTable;
  journals: typeof import("./native-actions.js").journals;
  domain: typeof import("./native-actions.js").domain;
  workerPid: typeof import("./native-actions.js").workerPid;
  killWorker: typeof import("./native-actions.js").killWorker;
  nextWorker: typeof import("./native-actions.js").nextWorker;
  stopAfterRecoveryFailure: typeof import("./native-actions.js").stopAfterRecoveryFailure;
  refused: typeof import("./native-actions.js").refused;
  find: typeof import("./native-actions.js").find;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  center: typeof import("./native-actions.js").center;
  app: typeof import("./native-actions.js").app;
}) {
  const {
    writeFixturePreferences,
    client,
    transport,
    ok,
    fixtureApp,
    workerApp,
    statePath,
    state,
    until,
    focusKept,
    prior,
    checks,
    check,
    fixtureCommand,
    observe,
    call,
    calls,
    connectIndependent,
    probeText,
    fieldValue,
    classify,
    domainState,
    substitutionTable,
    journals,
    domain,
    workerPid,
    killWorker,
    nextWorker,
    stopAfterRecoveryFailure,
    refused,
    find,
    fixtureTime,
    eventsSince,
    center,
    app,
  } = suiteContext;

  writeFixturePreferences();
  await client.connect(transport);
  const permissions = await ok("macos_permissions");
  if (permissions.accessibility !== true) {
    suiteContext.blocked =
      "The isolated build worker has no Accessibility grant; UI verification blocked.";
    throw new Error(suiteContext.blocked);
  }
  suiteContext.fixture = await launchInBackground(
    fixtureApp,
    [statePath, "main"],
    async () => {
      const pid = (await state()).pid;
      return pid > 0 ? pid : undefined;
    },
  );
  await until(state, (s) => s.web?.ta !== undefined, "web view loaded", 10000);
  await Bun.sleep(500);
  await focusKept("fixture launch");
  suiteContext.baseline = await ok("macos_permissions");
  const userPrior = prior();
  checks.push({
    name: "fixture launched in the background with its own substitution settings",
    ok:
      suiteContext.baseline.frontmostPid !== suiteContext.fixture.pid &&
      !(await state()).active,
    detail: { userPrior, flags: (await state()).followFlags },
  });

  // Run the clean no-focus contract before the matrix first focuses WebKit. Keep the
  // inconsistent/stale-focus safety case later after those cross-framework interactions.
  await check(
    "target focused without a focused element is refused",
    async () => {
      await fixtureCommand("focus none");
      const before = await state();
      const o = await observe();
      const focusedControls = o.elements.filter(
        (item) =>
          item.focused && !["AXWindow", "AXApplication"].includes(item.role),
      );
      assert.equal(
        focusedControls.length,
        0,
        `fixture must expose no focused content before input: ${JSON.stringify({ fixtureFocus: before.focus, focusedControls })}`,
      );
      const reply = await call("macos_press_key", {
        observationId: o.observationId,
        key: "k",
        target: "focused",
      });
      await Bun.sleep(200);
      const after = await state();
      assert.equal(
        after.canvasKeys,
        before.canvasKeys,
        "unfocused input is not dispatched",
      );
      const context = JSON.stringify({
        error: reply.error,
        fixtureFocus: before.focus,
        observedFocused: o.elements
          .filter((item) => item.focused)
          .map(({ elementId, role }) => ({ elementId, role })),
      });
      assert.equal(reply.ok, false, `expected no_focused_element: ${context}`);
      assert.equal(reply.error?.code, "no_focused_element", context);
      return reply.error;
    },
  );
  // ---- 1. Substitution matrix: field × route × disableSubstitutions ----
  for (const field of ["follow", "explicit", "field", "web-ta", "web-ce"])
    for (const route of ["accessibility", "keys", "value"])
      for (const protect of [false, true])
        await check(
          `substitutions ${field} ${route} disableSubstitutions=${protect}`,
          async () =>
            scenario1({
              fixtureCommand,
              field,
              until,
              state,
              observe,
              call,
              probeText,
              route,
              protect,
              fieldValue,
              classify,
              domainState,
              userPrior,
              substitutionTable,
              journals,
            }),
        );
  await check("protected keys report Unicode grapheme differences", async () =>
    scenario1({
      fixtureCommand,
      field: "follow",
      until,
      state,
      observe,
      call,
      probeText: `e\u0301 👩‍💻 ${probeText}`,
      route: "keys",
      protect: true,
      requireDifference: true,
      fieldValue,
      classify,
      domainState,
      userPrior,
      substitutionTable,
      journals,
    }),
  );
  await focusKept("substitution matrix");

  // ---- 2. Restoration after a concurrent user change, a worker kill and an owner kill ----
  await check(
    "a key the user changes during the suspension is preserved",
    async () =>
      scenario2({
        fixtureCommand,
        observe,
        call,
        until,
        domainState,
        domain,
        writeFixturePreferences,
        journals,
        userPrior,
      }),
  );

  await check(
    "worker killed mid-type: the owner restores the settings",
    async () =>
      scenario3({
        fixtureCommand,
        workerPid,
        observe,
        call,
        until,
        domainState,
        journals,
        killWorker,
        userPrior,
        nextWorker,
        state,
        calls,
      }),
  );

  await check(
    "worker and owner killed: the next worker launch restores from the journal",
    async () =>
      scenario4({
        fixtureCommand,
        workerPid,
        observe,
        call,
        until,
        domainState,
        journals,
        domain,
        killWorker,
        nextWorker,
        stopAfterRecoveryFailure,
        workerApp,
        state,
        calls,
        userPrior,
      }),
  );
  await focusKept("restoration");

  // ---- 3. Replace mode and the overwrite guard ----
  await check(
    "replace refuses a non-empty field and preserves its contents",
    async () => scenario5({ fixtureCommand, observe, refused, state }),
  );
  await check(
    "replacement preview stays with the observation owner",
    async () =>
      replacementAuthority({
        fixtureCommand,
        observe,
        call,
        state,
        connectIndependent,
      }),
  );
  await check(
    "replace with overwrite reports prior metadata and updates the field",
    async () => scenario6({ fixtureCommand, observe, ok, until, state }),
  );
  await check("replace on an empty field needs no overwrite", async () =>
    scenario7({ fixtureCommand, observe, ok, until, state }),
  );
  // A tab in a one-line field is the Tab key, as on a keyboard (docs/features/native-actions.md,
  // section 8): a spreadsheet cell or a form moves on; inserted as text it stayed in one field.
  await check(
    "a tab typed into a one-line field moves on to the next field",
    async () => scenario8({ fixtureCommand, observe, ok, until, state }),
  );
  await check("text never follows a Tab into a secure field", async () =>
    scenario9({ fixtureCommand, observe, refused, until, state }),
  );
  // Focus that settles on a control that is no text (a checkbox's AXValue is settable too) stops
  // the typing: a space would toggle it (review of eabeb57).
  await check("text never follows a Tab into a checkbox", async () =>
    scenario10({ fixtureCommand, observe, refused, state }),
  );
  // The rest of the text waits for focus to settle on another editable field of the same window
  // (review of 90cee1b): a Tab that moves nothing stops the typing there.
  // The Tab-row bench (review of 90cee1b and eabeb57): each run waits for its text to land and
  // each Tab for focus to move; a 20-cell row stays well inside the speed gate.
  await check(
    "a 20-cell row typed with Tabs fills every cell quickly",
    async () => scenario11({ fixtureCommand, until, state, observe, find, ok }),
  );
  await check("text stops after a Tab that does not move focus", async () =>
    scenario12({ fixtureCommand, observe, refused, state }),
  );
  await check(
    "a line break before the end of the text into a one-line field is refused before typing",
    async () => scenario13({ fixtureCommand, observe, refused, state }),
  );
  await check("replace reports bounded metadata for long content", async () =>
    scenario14({ fixtureCommand, observe, ok, until, state }),
  );
  await check("replace in a WebKit textarea", async () =>
    scenario15({ fixtureCommand, until, state, observe, call }),
  );
  await check("replace never touches a secure field", async () =>
    scenario16({ fixtureCommand, observe, refused, state }),
  );
  await focusKept("replace");

  // ---- 4. target: "focused" ----
  await check("press_key target focused reaches a canvas", async () =>
    scenario17({ fixtureCommand, observe, ok, until, state }),
  );
  await check("type_text target focused types keys into a canvas", async () =>
    scenario18({ fixtureCommand, observe, ok, until, state }),
  );
  await check("click target focused presses the focused canvas", async () =>
    scenario19({
      fixtureTime,
      fixtureCommand,
      observe,
      ok,
      until,
      eventsSince,
    }),
  );
  // AXPress refused or unsupported means the press did not happen: the click goes to the element's
  // centre with the pointer instead of failing (smoke-2 878dd2c5, Disk Utility -25205).
  await check(
    productRuntime() === "rust"
      ? "a failed AXPress reports unknown and never replays as a pointer click"
      : "a click on an element that refuses AXPress lands with the pointer",
    async () =>
      scenario20({
        fixtureTime,
        observe,
        find,
        ok,
        refused,
        until,
        eventsSince,
      }),
  );
  // The fallback clicks only the element itself (review of 354cadd): not another element lying
  // over its centre, and not a disabled one; both keep the refusal.
  for (const [label, what] of [
    ["Covered refusing press", "another element covers"],
    ["Disabled refusing press", "is disabled"],
  ] as const) {
    await check(
      `a refused press on an element that ${what} keeps the refusal and clicks nothing`,
      async () =>
        scenario21({ fixtureTime, observe, find, label, refused, eventsSince }),
    );
  }
  await check(
    "a focused control that loses focus after observation is refused as changed",
    async () => {
      await fixtureCommand("focus canvas");
      const before = await state();
      const o = await observe();
      assert.equal(
        find(o, "Canvas").focused,
        true,
        "canvas was focused in the observation",
      );
      await fixtureCommand("focus none");
      const moved = await state();
      const reply = await call("macos_press_key", {
        observationId: o.observationId,
        key: "k",
        target: "focused",
      });
      await Bun.sleep(200);
      const after = await state();
      assert.equal(
        after.canvasKeys,
        before.canvasKeys,
        "stale focus receives no input",
      );
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(
        reply.error?.code,
        "element_changed",
        JSON.stringify({ error: reply.error, fixtureFocus: moved.focus }),
      );
      assert.equal(reply.error?.details?.outcome, "refused");
      assert.equal(reply.error?.details?.replay, false);
      return { error: reply.error, fixtureFocus: moved.focus };
    },
  );
  await check("type_text target focused refuses a secure field", async () => {
    await fixtureCommand("focus secure");
    const o = await observe();
    return await refused(
      "macos_type_text",
      { observationId: o.observationId, text: "x", target: "focused" },
      "secure_field",
    );
  });

  // ---- 5. Drag paths ----
  await check("drag follows a multi-point path", async () =>
    scenario22({ observe, find, fixtureTime, ok, until, eventsSince }),
  );
  await check("drag path validation", async () =>
    scenario23({
      observe,
      call,
      find,
      refused,
      center,
      fixtureTime,
      eventsSince,
    }),
  );
  await focusKept("drag");

  // Screenshot pixels passed as screen points landed on another app (smoke-1 on 6f91869,
  // Anaconda a08d4ef6): the refusal names the screen point those pixels are.
  await check(
    "a point refused outside the app names the screen point its screenshot pixels are",
    async () => scenario24({ call, app, observe, refused }),
  );
  return { userPrior };
}
