import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
export async function phase3(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  find: typeof import("./native-actions.js").find;
  call: typeof import("./native-actions.js").call;
  interruptions: string[];
  state: typeof import("./native-actions.js").state;
  hardwareInterruptions: typeof import("./native-actions.js").hardwareInterruptions;
  UserInterrupted: new (message?: string) => Error;
  typingRows: typeof import("./native-actions.js").typingRows;
  check: typeof import("./native-actions.js").check;
  onceMoreIfUser: <T>(
    body: () => Promise<T>,
  ) => () => Promise<T | { interruptedByUserInput: string; retry: Awaited<T> }>;
  focusKept: typeof import("./native-actions.js").focusKept;
  center: typeof import("./native-actions.js").center;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  injector: typeof import("./native-actions.js").injector;
  fixture: typeof import("./native-actions.js").fixture;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  menuInputTable: typeof import("./native-actions.js").menuInputTable;
}) {
  const {
    fixtureCommand,
    observe,
    ok,
    find,
    call,
    interruptions,
    state,
    hardwareInterruptions,
    UserInterrupted,
    typingRows,
    check,
    onceMoreIfUser,
    focusKept,
    center,
    fixtureTime,
    injector,
    eventsSince,
    menuInputTable,
  } = suiteContext;

  // ---- 8. The default typing path never types twice (follow-up; section 8 of the doc) ----
  // The fixture stalls its main thread inside the next insertion, so the Accessibility insert is
  // answered late or not at all. No typing option is passed: this is the shared default route.
  const typedOnce = async (
    text: string,
    stallMs: number,
    afterContextMenu: boolean,
  ) => {
    await fixtureCommand("clear");
    await fixtureCommand("focus follow");
    if (afterContextMenu) {
      const o = await observe();
      await ok("macos_context_menu", {
        observationId: o.observationId,
        elementId: find(o, "Context target").elementId,
      });
    }
    await fixtureCommand(`stall ${stallMs}`);
    const o = await observe();
    const sent = Date.now();
    const reply = await call("macos_type_text", {
      observationId: o.observationId,
      text,
    });
    const replyMs = Date.now() - sent;
    // Refused before the insert reached the fixture (the user's own input in its quiet period):
    // nothing was typed, so the case may run once more.
    if (
      interruptions.includes(String(reply.error?.code)) &&
      !(await state()).events.some((event) => event.kind === "stall")
    ) {
      hardwareInterruptions.push({
        label: `typing ${text}`,
        error: reply.error?.code,
      });
      throw new UserInterrupted(String(reply.error?.message));
    }
    // Let the stall end and anything still queued (a late insert, fallback keys) arrive.
    await Bun.sleep(Math.max(0, stallMs - replyMs) + 1500);
    const settled = await state();
    const row = {
      stallMs,
      afterContextMenu,
      replyMs,
      reply: reply.ok ? "ok" : reply.error?.code,
      field: settled.follow,
      stalls: settled.events.filter((event) => event.kind === "stall"),
    };
    typingRows.push(row);
    assert.equal(settled.follow, text, `typed once: ${JSON.stringify(row)}`);
    assert.ok(
      reply.ok || reply.error?.code === "insert_uncertain",
      JSON.stringify(row),
    );
    return row;
  };
  await check(
    "default type_text after a context menu types a stalled insert once",
    onceMoreIfUser(() => typedOnce("short", 2500, true)),
  );
  await check(
    "default type_text types an insert stalled past two AX timeouts once",
    onceMoreIfUser(() => typedOnce("late", 13000, false)),
  );
  await focusKept("default typing");

  // ---- 9. The user's own input while our context menu is open (section 9 of the doc) ----
  // The fixture holds its next menu for 1 s, before it shows or while it tracks, and another
  // process sends input to the fixture 300 ms into the call.
  const menuWithUserInput = async (
    stall: "before" | "during",
    input: string[],
    path?: string[],
  ) => {
    await fixtureCommand("clear");
    // An earlier case's interruption needs its quiet period before the next explicit read.
    await Bun.sleep(900);
    const o = await observe();
    const target = find(o, "Context target");
    const pad = center(find(o, "Drag pad"));
    const args =
      input[0] === "click" ? ["click", String(pad.x), String(pad.y)] : input;
    await fixtureCommand(`menu-stall ${stall} 1000`);
    const t = await fixtureTime();
    const pending = call("macos_context_menu", {
      observationId: o.observationId,
      elementId: target.elementId,
      ...(path ? { path } : {}),
    });
    await Bun.sleep(300);
    execFileSync(injector, [String(suiteContext.fixture?.pid), ...args]);
    const reply = await pending;
    await Bun.sleep(1500);
    const events = await eventsSince(t, [
      "menu_right_down",
      "menu_open",
      "menu_close",
      "menu_choose",
      "menu_stall",
      "drag_down",
    ]);
    await Bun.sleep(800);
    const after = await observe();
    const row = {
      stall,
      input: input.join(" "),
      path: path ?? null,
      reply: reply.ok
        ? { ok: true, contextMenu: reply.data?.contextMenu }
        : reply.error,
      fixtureEvents: events.map((event) => [
        event.kind,
        event.item ?? event.phase ?? null,
      ]),
      menuOpenAfter: after.elements.some((item) => item.role === "AXMenu"),
    };
    menuInputTable.push(row);
    assert.equal(reply.ok, false, `never a success: ${JSON.stringify(row)}`);
    assert.equal(
      events.filter((event) => event.kind === "menu_right_down").length,
      1,
      JSON.stringify(row),
    );
    assert.equal(
      events.filter((event) => event.kind === "menu_open").length,
      1,
      JSON.stringify(row),
    );
    assert.doesNotMatch(
      reply.error?.message ?? "",
      /nothing was sent|before dispatch/i,
      JSON.stringify(row),
    );
    assert.equal(reply.error?.details?.outcome, "unknown", JSON.stringify(row));
    assert.equal(
      reply.error?.details?.requiresObservation,
      true,
      JSON.stringify(row),
    );
    assert.equal(reply.error?.details?.replay, false, JSON.stringify(row));
    assert.ok(
      interruptions.includes(String(reply.error?.code)),
      JSON.stringify(row),
    );
    const report = reply.error?.details?.contextMenu as
      | { closed?: boolean; chosen?: unknown }
      | undefined;
    assert.equal(report?.closed, true, JSON.stringify(row));
    // The monitor sees input sent to a busy app only when the app takes it, so a choice sent in
    // that window can precede it: then the refusal names it. Never a choice the result hides.
    const ours = events.some(
      (event) => event.kind === "menu_choose" && event.item === path?.at(-1),
    );
    assert.deepEqual(
      report?.chosen ?? null,
      ours ? path : null,
      JSON.stringify(row),
    );
    assert.equal(
      events.filter((event) => event.kind === "menu_open").length,
      events.filter((event) => event.kind === "menu_close").length,
      `menu left open: ${JSON.stringify(row)}`,
    );
    assert.equal(row.menuOpenAfter, false, JSON.stringify(row));
    return row;
  };
  for (const [stall, input, path] of [
    ["before", ["control"], ["Beta"]],
    ["before", ["escape"], ["Beta"]],
    ["before", ["down-return"], ["Beta"]],
    ["before", ["click"], ["Beta"]],
    ["during", ["control"], ["Beta"]],
    ["during", ["down-return"], ["Beta"]],
    ["during", ["control"], undefined],
  ] as const)
    await check(
      `context menu with the user's ${input.join(" ")} ${stall === "before" ? "before it shows" : "while it is open"}${path ? "" : " (list only)"}`,
      () => menuWithUserInput(stall, [...input], path && [...path]),
    );
  await focusKept("context menus and user input");
}
