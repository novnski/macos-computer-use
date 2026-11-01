import assert from "node:assert/strict";
import { foregroundSkipReason, foregroundTests } from "./focus-guard.js";
import type { Reply } from "./native-actions.js";
import {
  explicitHoverJs,
  foregroundHover,
} from "./native-actions-case-25-foreground-hover.js";
import { scenario25 } from "./native-actions-case-25-scenario.js";
import { scenario26 } from "./native-actions-case-26-hover-web-content.js";
import { scenario27 } from "./native-actions-case-27-background-hover-in-an-appkit-app-is-refused-with-the-tool-tip-t.js";
export async function phase2(suiteContext: {
  check: typeof import("./native-actions.js").check;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  ok: typeof import("./native-actions.js").ok;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  hoverTable: typeof import("./native-actions.js").hoverTable;
  state: typeof import("./native-actions.js").state;
  refused: typeof import("./native-actions.js").refused;
  unverified: typeof import("./native-actions.js").unverified;
  dir: typeof import("./native-actions.js").dir;
  client: typeof import("./native-actions.js").client;
  focusKept: typeof import("./native-actions.js").focusKept;
  hardwareInterruptions: typeof import("./native-actions.js").hardwareInterruptions;
  call: typeof import("./native-actions.js").call;
  contextMenuTable: typeof import("./native-actions.js").contextMenuTable;
  until: typeof import("./native-actions.js").until;
  center: typeof import("./native-actions.js").center;
}) {
  const {
    check,
    observe,
    find,
    fixtureTime,
    ok,
    eventsSince,
    hoverTable,
    state,
    refused,
    unverified,
    dir,
    client,
    focusKept,
    hardwareInterruptions,
    call,
    contextMenuTable,
    until,
    center,
  } = suiteContext;

  // ---- 6. Hover ----
  // Measurement with an explicit pointer route (the default refuses AppKit hover, below). Two
  // passes: one run after the drag delivered no events to its first two targets.
  for (const pass of [1, 2])
    for (const label of [
      "Hover always",
      "Hover active app",
      "Hover key window",
      "Tool tip button",
    ])
      await check(`hover ${label} (pass ${pass})`, async () =>
        scenario25({
          observe,
          find,
          label,
          fixtureTime,
          ok,
          eventsSince,
          pass,
          hoverTable,
        }),
      );
  await check("hover web content", async () =>
    scenario26({ observe, fixtureTime, ok, eventsSince, state, hoverTable }),
  );
  await check(
    "background hover in an AppKit app is refused with the tool tip text",
    async () =>
      scenario27({ observe, find, fixtureTime, refused, eventsSince }),
  );
  await check("hover outside the windows is refused", async () => {
    const o = await observe();
    const before = await fixtureTime();
    const error = await refused(
      "macos_move",
      { observationId: o.observationId, x: -5000, y: -5000 },
      "outside_app_window",
    );
    await Bun.sleep(200);
    assert.equal((await eventsSince(before, ["window_event"])).length, 0);
    return error;
  });
  if (foregroundTests && process.env.MACOS_COMPUTER_USE_E2E_VM === "1") {
    await check(
      "foreground hover tracks, observes tooltip, and restores focus and pointer",
      async () =>
        foregroundHover({
          observe,
          find,
          fixtureTime,
          eventsSince,
          ok,
          until,
          state,
          dir,
        }),
    );
    await check(
      "explicit hover JS returns observed AXHelp and route",
      async () => explicitHoverJs({ state, client }),
    );
  } else {
    unverified.push(
      `hover through a foreground lease: ${foregroundSkipReason}; VM only`,
    );
  }
  await focusKept("hover");

  // ---- 7. Context menus ----
  // The user's own input reaching the target while the menu is open makes the call refuse
  // (section 9 of the doc). That is the user's, not a test failure: record it, wait out the quiet
  // period and run the case once more.
  const interruptions = [
    "user_interaction_active",
    "user_intervention_requires_observation",
  ];
  class UserInterrupted extends Error {}
  const notInterrupted = (reply: Reply, label: string) => {
    const report = reply.error?.details?.contextMenu as
      | { inputSource?: string }
      | undefined;
    // Hardware input during the call, or a refusal before the menu opened because such input
    // is still inside its quiet period (no menu report then).
    const notDispatched =
      reply.error?.details?.outcome === "refused" ||
      reply.error?.details?.delivery === "not_delivered";
    if (
      interruptions.includes(String(reply.error?.code)) &&
      notDispatched &&
      (report === undefined || report.inputSource === "hardware_or_system")
    ) {
      hardwareInterruptions.push({ label, report });
      throw new UserInterrupted(JSON.stringify(report));
    }
    return reply;
  };
  const onceMoreIfUser =
    <T>(body: () => Promise<T>) =>
    async () => {
      try {
        return await body();
      } catch (error) {
        if (!(error instanceof UserInterrupted)) throw error;
        await Bun.sleep(1500);
        return { interruptedByUserInput: error.message, retry: await body() };
      }
    };
  await check(
    "context menu lists items and closes",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const t = await fixtureTime();
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          elementId: target.elementId,
        }),
        "context menu lists items and closes",
      );
      const events = await eventsSince(t, [
        "menu_open",
        "menu_close",
        "menu_choose",
        "menu_right_down",
      ]);
      const row = {
        case: "list",
        actions: target.actions,
        reply: reply.ok ? reply.data?.contextMenu : reply.error,
        events,
      };
      contextMenuTable.push(row);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      const menu = reply.data?.contextMenu as Record<string, unknown>;
      assert.equal(menu.closed, true);
      assert.equal(menu.frontmostChanged, false);
      assert.equal(menu.pointerMoved, false);
      assert.deepEqual(
        (menu.items as { title: string; separator?: boolean }[])
          .filter((item) => !item.separator)
          .map((item) => item.title),
        ["Alpha", "Beta", "More", "Disabled"],
      );
      assert.equal(
        events.some((event) => event.kind === "menu_choose"),
        false,
      );
      return row;
    }),
  );
  await check(
    "context menu chooses a submenu item",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const t = await fixtureTime();
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          elementId: target.elementId,
          path: ["More", "Gamma"],
        }),
        "context menu chooses a submenu item",
      );
      const events = await until(
        () => eventsSince(t, ["menu_open", "menu_close", "menu_choose"]),
        (e) => e.some((event) => event.kind === "menu_close"),
        "menu closed",
      );
      const row = {
        case: "choose",
        reply: reply.ok ? reply.data?.contextMenu : reply.error,
        events,
      };
      contextMenuTable.push(row);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      assert.ok(
        events.some(
          (event) => event.kind === "menu_choose" && event.item === "Gamma",
        ),
      );
      assert.equal(
        events.some((event) => event.active),
        false,
      );
      return row;
    }),
  );
  await check(
    "context menu refuses a disabled item and closes",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          elementId: target.elementId,
          path: ["Disabled"],
        }),
        "context menu refuses a disabled item and closes",
      );
      assert.equal(
        reply.error?.code,
        "menu_item_disabled",
        JSON.stringify(reply),
      );
      await Bun.sleep(300);
      const o2 = await observe();
      assert.equal(
        o2.elements.some((item) => item.role === "AXMenu"),
        false,
      );
      return "closed";
    }),
  );
  await check(
    "context menu by right-click",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const t = await fixtureTime();
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          ...center(target),
          method: "right_click",
          path: ["Beta"],
        }),
        "context menu by right-click",
      );
      await Bun.sleep(400);
      const events = await eventsSince(t);
      const row = {
        case: "right_click",
        reply: reply.ok ? reply.data?.contextMenu : reply.error,
        events: events.map((event) => [event.kind, event.item, event.active]),
      };
      contextMenuTable.push(row);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      const menu = reply.data?.contextMenu as Record<string, unknown>;
      assert.equal(menu.closed, true);
      assert.equal(menu.frontmostChanged, false);
      assert.equal(menu.pointerMoved, false);
      assert.deepEqual(menu.chosen, ["Beta"]);
      assert.equal(
        events.filter((event) => event.kind === "menu_right_down").length,
        1,
      );
      assert.equal(
        events.filter(
          (event) => event.kind === "menu_choose" && event.item === "Beta",
        ).length,
        1,
      );
      assert.equal(
        events.some((event) => event.active),
        false,
      );
      return row;
    }),
  );
  await focusKept("context menus");
  return { interruptions, onceMoreIfUser, UserInterrupted };
}
