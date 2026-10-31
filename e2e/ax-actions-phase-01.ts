// Ordered ax-actions scenario phase 1; the entry owns cleanup and artifacts.
import { scenario1 } from "./ax-actions-case-01-scenario.js";
import { scenario2 } from "./ax-actions-case-02-scenario.js";
import { scenario3 } from "./ax-actions-case-03-scenario.js";
import { scenario4 } from "./ax-actions-case-04-wheel-scroll-comparison-approximate-background.js";
import { scenario5 } from "./ax-actions-case-05-position-on-an-element-outside-any-scroll-area-is-refused.js";
import { scenario6 } from "./ax-actions-case-06-menu-listing-with-shortcuts-and-background-enabled-state.js";
import { scenario7 } from "./ax-actions-case-07-scenario.js";
import { launchInBackground } from "./focus-guard.js";
export async function phase1(suiteContext: {
  client: typeof import("./ax-actions.js").client;
  transport: typeof import("./ax-actions.js").transport;
  ok: typeof import("./ax-actions.js").ok;
  suiteStart: typeof import("./ax-actions.js").suiteStart;
  blocked: typeof import("./ax-actions.js").blocked;
  fixturePid: typeof import("./ax-actions.js").fixturePid;
  fixtureApp: typeof import("./ax-actions.js").fixtureApp;
  statePath: typeof import("./ax-actions.js").statePath;
  state: typeof import("./ax-actions.js").state;
  focusKept: typeof import("./ax-actions.js").focusKept;
  baseline: typeof import("./ax-actions.js").baseline;
  checks: typeof import("./ax-actions.js").checks;
  check: typeof import("./ax-actions.js").check;
  observe: typeof import("./ax-actions.js").observe;
  area: typeof import("./ax-actions.js").area;
  scrollTable: typeof import("./ax-actions.js").scrollTable;
  resetScroll: typeof import("./ax-actions.js").resetScroll;
  label: typeof import("./ax-actions.js").label;
  refused: typeof import("./ax-actions.js").refused;
  inside: typeof import("./ax-actions.js").inside;
  invocationsSince: typeof import("./ax-actions.js").invocationsSince;
  call: typeof import("./ax-actions.js").call;
  until: typeof import("./ax-actions.js").until;
  find: typeof import("./ax-actions.js").find;
  app: typeof import("./ax-actions.js").app;
  dir: typeof import("./ax-actions.js").dir;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  menuTable: typeof import("./ax-actions.js").menuTable;
}) {
  const {
    client,
    transport,
    ok,
    fixtureApp,
    statePath,
    state,
    focusKept,
    checks,
    check,
    observe,
    area,
    scrollTable,
    resetScroll,
    label,
    refused,
    inside,
    invocationsSince,
    call,
    until,
    find,
    app,
    dir,
    fixtureCommand,
    menuTable,
  } = suiteContext;

  await client.connect(transport);
  const permissions = await ok("macos_permissions");
  suiteContext.suiteStart = permissions;
  if (permissions.accessibility !== true) {
    suiteContext.blocked =
      "The isolated build worker has no Accessibility grant; UI verification blocked.";
    throw new Error(suiteContext.blocked);
  }
  suiteContext.fixturePid = (
    await launchInBackground(fixtureApp, [statePath], async () => {
      const pid = (await state()).pid;
      return pid > 0 ? pid : undefined;
    })
  ).pid;
  await Bun.sleep(800);
  await focusKept("fixture launch");
  suiteContext.baseline = await ok("macos_permissions");
  checks.push({
    name: "fixture launched in the background",
    ok:
      suiteContext.baseline.frontmostPid ===
        suiteContext.suiteStart.frontmostPid &&
      suiteContext.baseline.frontmostPid !== suiteContext.fixturePid &&
      !(await state()).active,
    detail: {
      fixturePid: suiteContext.fixturePid,
      frontmostPid: suiteContext.baseline.frontmostPid,
      worker: {
        pid: suiteContext.baseline.pid,
        buildId: suiteContext.baseline.buildId,
      },
    },
  });

  // ---- Exact positions through the scroll bar value ----
  const positionCases: [
    "rows" | "plain",
    number | undefined,
    number | undefined,
  ][] = [
    ["rows", 0.5, undefined],
    ["rows", 0.25, 0.4],
    ["rows", 1, undefined],
    ["rows", 0.731, 0.05],
    ["rows", 0, 0],
    ["plain", 0, undefined],
    ["plain", 1, undefined],
    ["plain", 0.3, undefined],
  ];
  for (const [which, vertical, horizontal] of positionCases)
    await check(
      `position ${which} vertical=${vertical} horizontal=${horizontal}`,
      async () =>
        scenario1({
          observe,
          area,
          which,
          ok,
          vertical,
          horizontal,
          state,
          scrollTable,
        }),
    );

  await focusKept("exact positions");
  // ---- Reveal an element ----
  const revealCases: {
    name: string;
    which: "rows" | "plain";
    text: string;
    strategy?: string;
    expect?: string;
    error?: string;
    start?: number;
  }[] = [
    {
      name: "AXScrollToVisible (element lists it)",
      which: "rows",
      text: "Row 97",
      expect: "scroll_to_visible",
    },
    {
      name: "auto without AXScrollToVisible",
      which: "rows",
      text: "Row 73",
      expect: "make_rect_visible",
    },
    {
      name: "forced make_rect_visible",
      which: "rows",
      text: "Row 73",
      strategy: "make_rect_visible",
      expect: "make_rect_visible",
    },
    {
      name: "forced scroll_bar",
      which: "rows",
      text: "Row 73",
      strategy: "scroll_bar",
      expect: "scroll_bar",
    },
    {
      name: "forced scroll_bar upward",
      which: "rows",
      text: "Row 12",
      strategy: "scroll_bar",
      expect: "scroll_bar",
      start: 3000,
    },
    {
      name: "forced scroll_to_visible where not listed",
      which: "rows",
      text: "Row 73",
      strategy: "scroll_to_visible",
      error: "reveal_unavailable",
    },
    { name: "already visible", which: "rows", text: "Row 2", expect: "none" },
    {
      name: "non-flipped document, auto",
      which: "plain",
      text: "Plain 30",
      expect: "make_rect_visible",
      start: 1622,
    },
    {
      name: "non-flipped document, scroll_bar",
      which: "plain",
      text: "Plain 30",
      strategy: "scroll_bar",
      expect: "scroll_bar",
      start: 1622,
    },
  ];
  for (const item of revealCases)
    await check(`reveal: ${item.name}`, async () =>
      scenario2({
        resetScroll,
        item,
        state,
        observe,
        label,
        refused,
        scrollTable,
        ok,
        area,
        inside,
        invocationsSince,
      }),
    );

  await focusKept("reveal");
  // ---- Pages ----
  const pageCases: {
    which: "rows" | "plain";
    direction: string;
    strategy: string;
    start: [number, number];
  }[] = [
    { which: "rows", direction: "down", strategy: "auto", start: [0, 0] },
    {
      which: "rows",
      direction: "up",
      strategy: "scroll_bar",
      start: [0, 1811],
    },
    { which: "rows", direction: "right", strategy: "auto", start: [0, 0] },
    {
      which: "rows",
      direction: "down",
      strategy: "page_action",
      start: [0, 1811],
    },
    {
      which: "rows",
      direction: "up",
      strategy: "page_action",
      start: [0, 1811],
    },
    {
      which: "rows",
      direction: "right",
      strategy: "page_action",
      start: [0, 0],
    },
    { which: "plain", direction: "down", strategy: "auto", start: [0, 811] },
    {
      which: "plain",
      direction: "down",
      strategy: "page_action",
      start: [0, 811],
    },
    {
      which: "plain",
      direction: "up",
      strategy: "page_action",
      start: [0, 811],
    },
  ];
  for (const item of pageCases)
    await check(
      `page ${item.which} ${item.direction} via ${item.strategy}`,
      async () =>
        scenario3({
          resetScroll,
          item,
          state,
          observe,
          area,
          call,
          scrollTable,
        }),
    );

  await focusKept("pages");
  // ---- Wheel comparison (the approximate fallback) ----
  await check("wheel scroll comparison (approximate, background)", async () =>
    scenario4({ resetScroll, observe, area, ok, until, state, scrollTable }),
  );

  await focusKept("wheel scroll");
  // ---- Error cases ----
  await check(
    "position on an element outside any scroll area is refused",
    async () => scenario5({ observe, find, refused }),
  );
  await check(
    "reveal of an element not inside a scroll area is refused",
    async () => {
      const o = await observe();
      return refused(
        "macos_scroll_to",
        {
          observationId: o.observationId,
          elementId: area(o, "Rows scroll area").elementId,
          mode: "reveal",
        },
        "not_in_scroll_area",
      );
    },
  );

  // ---- Menus: listing ----
  let listing: Record<string, unknown> = {};
  await check(
    "menu listing with shortcuts and background enabled state",
    async () =>
      scenario6({
        get listing() {
          return listing;
        },
        set listing(value) {
          listing = value;
        },
        ok,
        app,
        dir,
      }),
  );

  await focusKept("menu listing");
  // ---- Menus: invocation in the background ----
  const invokeCases: {
    path: string[];
    ran?: string;
    error?: string;
    before?: string;
  }[] = [
    { path: ["Actions", "Delegate Command"], ran: "delegate" },
    // Only a trailing ellipsis differs: the same command (section 11z).
    { path: ["Actions", "Delegate Command…"], ran: "delegate" },
    // Two items with one title, the second its Option alternate: the primary runs.
    { path: ["Actions", "Twin Command"], ran: "twin" },
    { path: ["Actions", "More", "Nested Command"], ran: "nested" },
    { path: ["Actions", "Window Command"], error: "menu_item_disabled" },
    {
      path: ["Actions", "Context Command"],
      error: "menu_item_disabled",
      before: "context on",
    },
    { path: ["Actions", "Disabled Command"], error: "menu_item_disabled" },
    { path: ["Actions", "More"], error: "menu_item_not_command" },
    { path: ["Actions", "No Such Command"], error: "menu_item_not_found" },
    { path: ["Apple", "About This Mac"], error: "menu_item_protected" },
  ];
  for (const item of invokeCases)
    await check(`menu invoke ${item.path.join(" > ")}`, async () =>
      scenario7({
        item,
        fixtureCommand,
        state,
        observe,
        refused,
        ok,
        invocationsSince,
        menuTable,
      }),
    );

  await focusKept("menu invocation");
  // ---- press_key mapped to menu commands ----
  const upperKeyShortcut = (
    listing.items as { path: string[]; shortcut?: string }[] | undefined
  )?.find(
    (item) => item.path.join(" > ") === "Actions > Upper Key Command",
  )?.shortcut;
  return { upperKeyShortcut };
}
