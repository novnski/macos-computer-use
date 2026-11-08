// Native AX action/precise scroll/context menu parity against the existing real AppKit fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  axHarness,
  type Observation,
  type Reply,
  type Row,
  refusal,
  success,
  until,
} from "./rust-ax-primitives-harness.js";
import { setValueObligations } from "./rust-ax-primitives-set-value.js";

type Geometry = {
  verticalKnob: number;
  horizontalKnob: number;
  x: number;
  y: number;
  visibleWidth: number;
  visibleHeight: number;
  documentWidth: number;
  documentHeight: number;
};
type Result = {
  observationId?: string;
  requiresObservation: boolean;
  axScroll?: Record<string, unknown>;
  contextMenu?: {
    method: string;
    closed: boolean;
    items: { title: string; items?: { title: string }[] }[];
    chosen: string[] | null;
    frontmostChanged: boolean;
    pointerMoved: boolean;
  };
};
const h = await axHarness();
let failure: unknown;
let enrolled = false;
const row = (observation: Observation, match: (row: Row) => boolean) => {
  const found = observation.elements.find(match);
  assert.ok(found, "fixture element is observable");
  return found;
};
const area = (observation: Observation, label = "Rows scroll area") =>
  row(observation, (r) => r.role === "AXScrollArea" && r.description === label);
const label = (observation: Observation, text: string) =>
  row(
    observation,
    (r) => r.value === text || r.title === text || r.description === text,
  );
async function scroll(
  options: Record<string, unknown>,
  label = "Rows scroll area",
) {
  const seen = await h.observe(h.scroll.pid);
  const target = area(seen, label);
  return h.wire({
    method: "scroll_to",
    observationId: seen.observationId,
    elementId: target.id,
    ...options,
  }).reply;
}
async function menu(path?: string[], method = "auto") {
  const seen = await h.observe(h.menus.pid);
  const target = label(seen, "Context target");
  return h.wire({
    method: "context_menu",
    observationId: seen.observationId,
    elementId: target.id,
    path,
    menuMethod: method,
  }).reply;
}
try {
  const connected = await h.wire({ method: "session_connected" }).reply;
  assert.equal(connected.ok, true, JSON.stringify(connected));
  enrolled = true;
  const seen = await h.observe(h.scroll.pid);
  const target = area(seen);
  const invalid = await h.wire({
    method: "scroll_to",
    observationId: seen.observationId,
    elementId: target.id,
    mode: "position",
    vertical: 1.1,
  }).reply;
  refusal(invalid, "invalid_scroll_position");
  const positioned = success<Result>(
    await h.wire({
      method: "scroll_to",
      observationId: seen.observationId,
      elementId: target.id,
      mode: "position",
      vertical: 0.5,
      horizontal: 0.25,
    }).reply,
  );
  assert.equal(positioned.axScroll?.strategy, "scroll_bar");
  assert.equal(positioned.axScroll?.withinTolerance, true);
  const actual = await until(
    async () => (await h.scroll.read()).scroll as Geometry,
    (s) =>
      Math.abs(s.verticalKnob - 0.5) < 0.002 &&
      Math.abs(s.horizontalKnob - 0.25) < 0.002,
    "exact normalized position",
  );
  const after = positioned.axScroll?.after as {
    vertical: { visibleLength: number };
    horizontal: { visibleLength: number };
  };
  const style = JSON.stringify(positioned.axScroll?.scrollerStyle);
  assert.ok(
    Math.abs(after.vertical.visibleLength - actual.visibleHeight) < 2,
    `vertical geometry matches actual viewport: ${after.vertical.visibleLength} vs ${actual.visibleHeight}, ${style}`,
  );
  assert.ok(
    Math.abs(after.horizontal.visibleLength - actual.visibleWidth) < 2,
    `horizontal geometry matches actual viewport: ${after.horizontal.visibleLength} vs ${actual.visibleWidth}, ${style}`,
  );
  refusal(
    await h.wire({
      method: "scroll_to",
      observationId: seen.observationId,
      elementId: target.id,
      mode: "position",
      vertical: 0,
    }).reply,
    "stale_observation",
  );
  const beforePage = (await h.scroll.read()).scroll as Geometry;
  const paged = success<Result>(
    await scroll({
      mode: "page",
      direction: "down",
      pages: 2,
      strategy: "scroll_bar",
    }),
  );
  assert.equal(paged.axScroll?.strategy, "scroll_bar");
  assert.equal(paged.axScroll?.directionMatched, true);
  await until(
    async () => (await h.scroll.read()).scroll as Geometry,
    (s) =>
      Math.abs(
        s.y -
          Math.min(
            s.documentHeight - s.visibleHeight,
            beforePage.y +
              2 *
                Math.max(
                  beforePage.visibleHeight - 10,
                  beforePage.visibleHeight / 2,
                ),
          ),
      ) < 2,
    "two actual viewport pages",
  );
  success(await scroll({ mode: "position", vertical: 0.5 }));
  const pageSeen = await h.observe(h.scroll.pid);
  const pageArea = area(pageSeen);
  const previous = (await h.scroll.read()).scroll as Geometry;
  const pageAction = await h.wire({
    method: "scroll_to",
    observationId: pageSeen.observationId,
    elementId: pageArea.id,
    mode: "page",
    direction: "down",
    pages: 2,
    strategy: "page_action",
  }).reply;
  // The row cannot predict this: observations do not read actions for AXScrollArea, and the engine
  // reads the live list. AppKit moves a flipped document backwards (docs/features/ax-actions.md),
  // so the fixture proves a real inversion. Asking for two pages proves it stops after the first.
  if (pageAction.ok)
    assert.equal(success<Result>(pageAction).axScroll?.directionMatched, true);
  else if (pageAction.error?.code === "page_action_unavailable") {
    assert.equal(pageAction.error.outcome, "refused");
    await Bun.sleep(300);
    assert.equal(
      ((await h.scroll.read()).scroll as Geometry).y,
      previous.y,
      "a refused page action moved nothing",
    );
  } else {
    refusal(pageAction, "page_direction_inverted");
    assert.equal(pageAction.error?.outcome, "unknown");
    await until(
      async () => (await h.scroll.read()).scroll as Geometry,
      (s) => s.verticalKnob < previous.verticalKnob,
      "opposite page movement was read back",
    );
    await Bun.sleep(300);
    const moved = (await h.scroll.read()).scroll as Geometry;
    assert.ok(
      Math.abs(previous.y - moved.y - (moved.visibleHeight - 10)) < 2,
      `stopped after the first opposite page: ${previous.y} to ${moved.y}`,
    );
  }
  success(await scroll({ mode: "position", vertical: 0, horizontal: 0 }));
  const custom = await h.observe(h.scroll.pid);
  const offscreen = label(custom, "Row 77");
  assert.ok(offscreen.actions.includes("AXScrollToVisible"));
  const revealed = success<Result>(
    await h.wire({
      method: "scroll_to",
      observationId: custom.observationId,
      elementId: offscreen.id,
      mode: "reveal",
      strategy: "scroll_to_visible",
    }).reply,
  );
  assert.equal(revealed.axScroll?.revealed, true);
  assert.equal(revealed.axScroll?.strategy, "scroll_to_visible");
  await until(
    async () => (await h.scroll.read()).invocations as { name: string }[],
    (events) => events.some((e) => e.name === "scrollToVisible:Row 77"),
    "fixture AX reveal handler ran",
  );
  success(await scroll({ mode: "position", vertical: 0, horizontal: 0 }));
  const arbitrary = await h.observe(h.scroll.pid);
  const secondary = label(arbitrary, "Row 87");
  refusal(
    await h.wire({
      method: "secondary_action",
      observationId: arbitrary.observationId,
      elementId: secondary.id,
      action: "AXUndeclaredAction",
    }).reply,
    "unsupported_action",
  );
  const declared = await h.wire({
    method: "secondary_action",
    observationId: arbitrary.observationId,
    elementId: secondary.id,
    action: "AXScrollToVisible",
  }).reply;
  // On macOS 27 AppKit returns -25205 after this handler ran (docs/features/ax-actions.md). A
  // secondary action has no readback to judge by, so that is outcome unknown, never replayed.
  if (declared.ok) success(declared);
  else {
    refusal(declared, "accessibility_action_outcome_unknown");
    assert.equal(declared.error?.outcome, "unknown");
  }
  const handlerRuns = async () =>
    ((await h.scroll.read()).invocations as { name: string }[]).filter(
      (e) => e.name === "scrollToVisible:Row 87",
    ).length;
  await until(
    handlerRuns,
    (runs) => runs > 0,
    "non-enumerated supported AX action ran",
  );
  await Bun.sleep(300);
  assert.equal(await handlerRuns(), 1, "the declared action ran exactly once");
  success(await scroll({ mode: "position", vertical: 0, horizontal: 0 }));
  const barReveal = await h.observe(h.scroll.pid);
  const stock = label(barReveal, "Row 90");
  const minimal = success<Result>(
    await h.wire({
      method: "scroll_to",
      observationId: barReveal.observationId,
      elementId: stock.id,
      mode: "reveal",
      strategy: "scroll_bar",
    }).reply,
  );
  assert.equal(minimal.axScroll?.revealed, true);
  assert.equal(minimal.axScroll?.strategy, "scroll_bar");
  success(await scroll({ mode: "position", vertical: 0, horizontal: 0 }));
  const rectangle = await h.observe(h.scroll.pid);
  const rectangleTarget = label(rectangle, "Row 60");
  const rectangleResult = await h.wire({
    method: "scroll_to",
    observationId: rectangle.observationId,
    elementId: rectangleTarget.id,
    mode: "reveal",
    strategy: "make_rect_visible",
  }).reply;
  if (rectangleResult.ok) {
    assert.equal(
      success<Result>(rectangleResult).axScroll?.strategy,
      "make_rect_visible",
    );
    assert.equal(success<Result>(rectangleResult).axScroll?.revealed, true);
  } else {
    refusal(rectangleResult, "reveal_unavailable");
    const attempts = rectangleResult.error?.details?.attempts as {
      available: boolean;
    }[];
    assert.equal(
      attempts[0]?.available,
      false,
      "forced rectangle route refuses only when the app does not expose it",
    );
  }
  success(
    await scroll({ mode: "position", vertical: 0.75 }, "Plain scroll area"),
  );
  const plain = (await h.scroll.read()).plain as Geometry;
  const plainPage = success<Result>(
    await scroll(
      { mode: "page", direction: "up", pages: 1, strategy: "scroll_bar" },
      "Plain scroll area",
    ),
  );
  assert.equal(plainPage.axScroll?.directionMatched, true);
  assert.ok(
    ((await h.scroll.read()).plain as Geometry).verticalKnob <
      plain.verticalKnob,
    "nonflipped document uses normalized top/left direction",
  );

  const listed = success<Result>(await menu());
  assert.equal(listed.contextMenu?.closed, true);
  assert.equal(listed.contextMenu?.chosen, null);
  assert.equal(listed.contextMenu?.frontmostChanged, false);
  assert.equal(listed.contextMenu?.pointerMoved, false);
  assert.ok(listed.contextMenu?.items.some((i) => i.title === "Alpha"));
  const chosen = success<Result>(await menu(["More", "Gamma"]));
  assert.deepEqual(chosen.contextMenu?.chosen, ["More", "Gamma"]);
  assert.equal(chosen.contextMenu?.closed, true);
  await until(
    async () =>
      (await h.menus.read()).events as { kind: string; item?: string }[],
    (events) =>
      events.some((e) => e.kind === "menu_choose" && e.item === "Gamma"),
    "nested context command reached fixture",
  );
  const disabled = await menu(["Disabled"]);
  refusal(disabled, "menu_item_disabled");
  assert.equal(
    (disabled.error?.details?.contextMenu as { closed: boolean } | undefined)
      ?.closed,
    true,
  );
  const missing = await menu(["No such item"]);
  refusal(missing, "menu_item_not_found");
  assert.equal(
    (missing.error?.details?.contextMenu as { closed: boolean } | undefined)
      ?.closed,
    true,
  );
  const right = success<Result>(await menu(["Alpha"], "right_click"));
  assert.equal(right.contextMenu?.method, "right_click");
  assert.equal(right.contextMenu?.closed, true);
  assert.equal(right.contextMenu?.pointerMoved, false);

  type MenuEvent = { kind: string; item?: string };
  const menuEvents = async () => (await h.menus.read()).events as MenuEvent[];
  const count = (events: MenuEvent[], kind: string) =>
    events.filter((e) => e.kind === kind).length;

  // The rows of this view are AXGroup, whose actions observations do not read, so show_menu rests
  // on the live list. The fixture proves the route: the command arrives with no right-click.
  const beforeShown = await menuEvents();
  const shown = success<Result>(await menu(["Beta"], "show_menu"));
  assert.equal(shown.contextMenu?.method, "show_menu");
  assert.deepEqual(shown.contextMenu?.chosen, ["Beta"]);
  assert.equal(shown.contextMenu?.closed, true);
  assert.equal(shown.contextMenu?.frontmostChanged, false);
  assert.equal(shown.contextMenu?.pointerMoved, false);
  const afterShown = await until(
    menuEvents,
    (events) =>
      events.some((e) => e.kind === "menu_choose" && e.item === "Beta"),
    "AXShowMenu menu command reached fixture",
  );
  assert.equal(
    count(afterShown, "menu_right_down"),
    count(beforeShown, "menu_right_down"),
    "show_menu sent no right-click",
  );

  const cancelledSeen = await h.observe(h.menus.pid);
  const contextTarget = label(cancelledSeen, "Context target");
  // The fixture writes its state every 100 ms; count from after the last menu's events landed.
  await Bun.sleep(150);
  const beforeCancel = await menuEvents();
  await h.menus.command("menu-stall before 900");
  const cancel = h.wire({
    method: "context_menu",
    observationId: cancelledSeen.observationId,
    elementId: contextTarget.id,
    menuMethod: "show_menu",
  });
  let answered: Reply | undefined;
  void cancel.reply.then(
    (reply) => {
      answered = reply;
    },
    () => {},
  );
  await until(
    async () => existsSync(h.menus.openedMarker) || answered !== undefined,
    Boolean,
    "fixture proved the menu opener dispatched",
  );
  assert.ok(
    existsSync(h.menus.openedMarker),
    `fixture proved the menu opener dispatched: ${JSON.stringify(answered)}`,
  );
  await h.cancel(cancel.id);
  const cancelled = await cancel.reply;
  refusal(cancelled, "cancelled");
  assert.equal(cancelled.error?.details?.outcome, "unknown");
  const cancelledMenu = cancelled.error?.details?.contextMenu as
    | { closed: boolean; method: string }
    | undefined;
  assert.equal(cancelledMenu?.method, "show_menu");
  assert.equal(
    cancelledMenu?.closed,
    true,
    "cancelled delayed opener cleaned its own menu",
  );
  // Independent of the reply: the fixture saw one opener, its menu close and no choice.
  await until(
    menuEvents,
    (events) => count(events, "menu_close") > count(beforeCancel, "menu_close"),
    "fixture saw the cancelled menu close",
  );
  await Bun.sleep(300);
  const afterCancel = await menuEvents();
  for (const [kind, added] of [
    ["menu_stall", 1],
    ["menu_open", 1],
    ["menu_close", 1],
    ["menu_right_down", 0],
    ["menu_choose", 0],
  ] as const)
    assert.equal(
      count(afterCancel, kind) - count(beforeCancel, kind),
      added,
      `${kind} after the cancelled opener, never replayed`,
    );
  assert.equal(
    success<Result>(await menu()).contextMenu?.closed,
    true,
    "context action recovers after cancellation",
  );
  const plist = resolve(h.privateDir, "blocked.plist");
  await writeFile(
    plist,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>InterfaceSettings</key><dict><key>blockedApps</key><array><dict><key>key</key><string>${h.scroll.bundle}</string><key>name</key><string>Rust AX Scroll Fixture</string></dict></array></dict></dict></plist>`,
  );
  const policy = await h.observe(h.scroll.pid);
  const policyTarget = area(policy);
  execFileSync("defaults", ["import", h.domain, plist]);
  await Bun.sleep(1200);
  refusal(
    await h.wire({
      method: "scroll_to",
      observationId: policy.observationId,
      elementId: policyTarget.id,
      mode: "position",
      vertical: 0,
    }).reply,
    "consent_denied",
  );
  // Last: its Stop all and turn end must not disturb the earlier cases.
  await setValueObligations(h, "ax-primitives-e2e");
} catch (error) {
  failure = error;
} finally {
  if (enrolled) {
    try {
      const disconnected = await h.wire({ method: "session_disconnected" })
        .reply;
      assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    } catch (error) {
      failure ??= error;
    }
  }
  await h.finish(failure);
}
if (failure) throw failure;
