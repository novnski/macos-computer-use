// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/ax-actions.ts
// Precise AX scrolling and background menu commands through the real MCP server and an isolated
// worker daemon, against e2e/AXActionsFixture.swift. Needs the signed worker's Accessibility grant;
// uses no screenshots. Writes artifacts/ax-actions-<timestamp>/result.json.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type FrontmostApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(
  root,
  `artifacts/ax-actions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
// A private worker: its own socket and launch lock.
const socket = socketPath();
// One stable executable path keeps the user's single Screen Recording approval (e2e/test-worker.ts).
const workerApp = await stageTestWorker(root);
const fixtureApp = resolve(root, "build/AX Actions Fixture.app");
const statePath = resolve(dir, "fixture-state.json");
const probe = resolve(dir, "ax-menu-probe");

await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await writeFile(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.ax-actions</string><key>CFBundleName</key><string>AX Actions Fixture</string><key>CFBundleExecutable</key><string>ax-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
for (const [source, output] of [
  [
    "e2e/AXActionsFixture.swift",
    `${fixtureApp}/Contents/MacOS/ax-actions-fixture`,
  ],
  ["e2e/AXMenuProbe.swift", probe],
] as const)
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      source,
      "-o",
      output,
    ],
    { cwd: root, stdio: "pipe" },
  );

type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = { observationId: string; elements: Element[] };
type ScrollState = {
  x: number;
  y: number;
  visibleWidth: number;
  visibleHeight: number;
  documentWidth: number;
  documentHeight: number;
  flipped: boolean;
};
type FixtureState = {
  pid: number;
  active: boolean;
  field: string;
  tracking: boolean;
  scroll: ScrollState;
  plain: ScrollState;
  invocations: { name: string; active: boolean; keyWindow: boolean }[];
  menuEvents: { event: string; menu?: string }[];
};
type ScrollReport = {
  strategy?: string;
  revealed?: boolean;
  attempts?: unknown;
  achieved?: unknown;
  withinTolerance?: boolean;
  moved?: boolean;
  directionMatched?: boolean;
  deltaPoints?: number;
  axErrors?: unknown;
  after: { visibleRect?: unknown; vertical: { offset: number } };
};
type Reply = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};

const checks: {
  name: string;
  ok: boolean;
  detail?: unknown;
  error?: string;
}[] = [];
const calls: Record<string, unknown>[] = [];
const scrollTable: Record<string, unknown>[] = [];
const menuTable: Record<string, unknown>[] = [];
async function check(name: string, body: () => Promise<unknown>) {
  try {
    checks.push({ name, ok: true, detail: await body() });
  } catch (error) {
    checks.push({
      name,
      ok: false,
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
}
const state = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!matches(value)) {
    if (Date.now() > end)
      throw new Error(`Timed out: ${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(50);
    value = await read();
  }
  return value;
}
const fixtureCommand = async (text: string) => {
  await writeFile(`${statePath}.cmd`, text);
  await Bun.sleep(400);
};

const client = new Client({ name: "ax-actions-e2e", version: "0.1.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(root, "dist/server.js")],
  stderr: "pipe",
  env: {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  } as Record<string, string>,
});
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const reply = (result.structuredContent as Reply | undefined) ?? {
    ok: !result.isError,
    data: { content: result.content },
  };
  calls.push({ name, args, ok: reply.ok, error: reply.error });
  return reply;
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const reply = await call(name, args);
  assert.equal(reply.ok, true, JSON.stringify(reply.error ?? reply));
  return reply.data ?? {};
}
async function refused(
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const reply = await call(name, args);
  assert.equal(reply.ok, false, `expected ${code}, got success`);
  assert.equal(reply.error?.code, code, JSON.stringify(reply.error));
  return reply.error;
}

/** Another MCP client: a session of its own, which has looked at nothing yet. */
async function connectSession(name: string) {
  const other = new Client({ name, version: "0.1.0" });
  await other.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env: {
        ...process.env,
        MACOS_COMPUTER_USE_APP_PATH: workerApp,
        MACOS_COMPUTER_USE_SOCKET_PATH: socket,
        MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
      } as Record<string, string>,
    }),
  );
  return other;
}
async function callOn(
  session: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await session.callTool({ name, arguments: args });
  const reply = (result.structuredContent as Reply | undefined) ?? {
    ok: !result.isError,
    data: { content: result.content },
  };
  calls.push({ name, args, ok: reply.ok, error: reply.error });
  return reply;
}

let fixturePid = 0;
let passed = false;
let blocked: string | undefined;
let baseline: Record<string, unknown> = {};
let suiteStart: Record<string, unknown> = {};
// Foreground-class steps (anything that opens menu tracking or changes the target's windows) run
// only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1, and are reported as skipped otherwise.
const foregroundAllowed = foregroundTests;
const skipped: string[] = [];
// The user's frontmost app before the suite; a test app taking it fails the run.
const userFront: FrontmostApp = frontmostApp();
const focusRecords: Record<string, unknown>[] = [];
async function focusKept(section: string) {
  await check(`user focus kept after ${section}`, async () => {
    const result = assertUserFocusKept(userFront, section);
    focusRecords.push({ section, ...result });
    return result;
  });
}
const started = Date.now();
const app = () => String(fixturePid);
const observe = async () =>
  (await ok("macos_observe", { app: app() })) as unknown as Observation;
function find(
  observation: Observation,
  predicate: (item: Element) => boolean,
  label: string,
) {
  const found = observation.elements.find(predicate);
  assert.ok(found, `missing ${label}`);
  return found;
}
const area = (o: Observation, name: string) =>
  find(
    o,
    (item) => item.role === "AXScrollArea" && item.description === name,
    name,
  );
const label = (o: Observation, text: string) =>
  find(o, (item) => item.role === "AXStaticText" && item.value === text, text);
const inside = (
  inner: NonNullable<Element["bounds"]>,
  outer: NonNullable<Element["bounds"]>,
) =>
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  inner.x + inner.width <= outer.x + outer.width + 1 &&
  inner.y + inner.height <= outer.y + outer.height + 1;
async function invocationsSince(count: number) {
  return (await state()).invocations.slice(count);
}
async function resetScroll(which: "rows" | "plain", x = 0, y = 0) {
  await fixtureCommand(`scroll ${x} ${y}${which === "plain" ? " plain" : ""}`);
  await until(
    state,
    (s) => {
      const g = which === "plain" ? s.plain : s.scroll;
      return Math.abs(g.x - x) < 0.5 && Math.abs(g.y - y) < 0.5;
    },
    "scroll reset",
  );
}

try {
  await client.connect(transport);
  const permissions = await ok("macos_permissions");
  suiteStart = permissions;
  if (permissions.accessibility !== true) {
    blocked =
      "The isolated build worker has no Accessibility grant; UI verification blocked.";
    throw new Error(blocked);
  }
  fixturePid = (
    await launchInBackground(fixtureApp, [statePath], async () => {
      const pid = (await state()).pid;
      return pid > 0 ? pid : undefined;
    })
  ).pid;
  await Bun.sleep(800);
  await focusKept("fixture launch");
  baseline = await ok("macos_permissions");
  checks.push({
    name: "fixture launched in the background",
    ok:
      baseline.frontmostPid === suiteStart.frontmostPid &&
      baseline.frontmostPid !== fixturePid &&
      !(await state()).active,
    detail: {
      fixturePid,
      frontmostPid: baseline.frontmostPid,
      worker: { pid: baseline.pid, buildId: baseline.buildId },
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
      async () => {
        const o = await observe();
        const target = area(
          o,
          which === "rows" ? "Rows scroll area" : "Plain scroll area",
        );
        const data = await ok("macos_scroll_to", {
          observationId: o.observationId,
          elementId: target.elementId,
          mode: "position",
          vertical,
          horizontal,
        });
        const scroll = data.scroll as ScrollReport;
        await Bun.sleep(150);
        const truth = (await state())[which === "rows" ? "scroll" : "plain"];
        const rangeY = truth.documentHeight - truth.visibleHeight;
        const rangeX = truth.documentWidth - truth.visibleWidth;
        // AppKit's value 0 is the top edge; a non-flipped document's origin is at the bottom.
        const expectedY =
          vertical === undefined
            ? undefined
            : truth.flipped
              ? vertical * rangeY
              : (1 - vertical) * rangeY;
        const expectedX =
          horizontal === undefined ? undefined : horizontal * rangeX;
        const row = {
          area: which,
          flipped: truth.flipped,
          requested: { vertical, horizontal },
          achievedValue: scroll.achieved,
          fixtureOffset: { x: truth.x, y: truth.y },
          expectedOffset: { x: expectedX, y: expectedY },
          errorPoints: {
            x: expectedX === undefined ? 0 : Math.abs(truth.x - expectedX),
            y: expectedY === undefined ? 0 : Math.abs(truth.y - expectedY),
          },
          reportedVisibleRect: scroll.after?.visibleRect,
          withinTolerance: scroll.withinTolerance,
        };
        scrollTable.push({ kind: "position", ...row });
        assert.equal(scroll.withinTolerance, true, JSON.stringify(scroll));
        assert.ok(
          row.errorPoints.x <= 1 && row.errorPoints.y <= 1,
          JSON.stringify(row),
        );
        if (truth.flipped && expectedY !== undefined)
          assert.ok(
            Math.abs(scroll.after.vertical.offset - truth.y) <= 3,
            `reported offset ${scroll.after.vertical.offset} vs ${truth.y}`,
          );
        return row;
      },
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
    await check(`reveal: ${item.name}`, async () => {
      await resetScroll(item.which, 0, item.start ?? 0);
      const before = (await state()).invocations.length;
      const o = await observe();
      const target = label(o, item.text);
      const args = {
        observationId: o.observationId,
        elementId: target.elementId,
        mode: "reveal",
        strategy: item.strategy ?? "auto",
      };
      if (item.error) {
        const error = await refused("macos_scroll_to", args, item.error);
        scrollTable.push({
          kind: "reveal",
          case: item.name,
          target: item.text,
          error: error?.code,
        });
        return error;
      }
      const data = await ok("macos_scroll_to", args);
      const scroll = data.scroll as ScrollReport;
      assert.equal(scroll.strategy, item.expect, JSON.stringify(scroll));
      assert.equal(scroll.revealed, true);
      await Bun.sleep(150);
      const after = await observe();
      const shown = label(after, item.text);
      const container = area(
        after,
        item.which === "rows" ? "Rows scroll area" : "Plain scroll area",
      );
      assert.ok(
        shown.bounds &&
          container.bounds &&
          inside(shown.bounds, container.bounds),
        "element inside the scroll area",
      );
      const truth = (await state())[item.which === "rows" ? "scroll" : "plain"];
      if (item.expect === "scroll_to_visible")
        assert.ok(
          (await invocationsSince(before)).some(
            (entry) => entry.name === `scrollToVisible:${item.text}`,
          ),
          "the element's own AXScrollToVisible ran",
        );
      const row = {
        kind: "reveal",
        case: item.name,
        target: item.text,
        strategy: scroll.strategy,
        attempts: scroll.attempts,
        startOffset: item.start ?? 0,
        fixtureOffset: { x: truth.x, y: truth.y },
        elementFrame: shown.bounds,
        scrollAreaFrame: container.bounds,
      };
      scrollTable.push(row);
      return row;
    });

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
      async () => {
        await resetScroll(item.which, ...item.start);
        const before = (await state())[
          item.which === "rows" ? "scroll" : "plain"
        ];
        const o = await observe();
        const target = area(
          o,
          item.which === "rows" ? "Rows scroll area" : "Plain scroll area",
        );
        const reply = await call("macos_scroll_to", {
          observationId: o.observationId,
          elementId: target.elementId,
          mode: "page",
          direction: item.direction,
          strategy: item.strategy,
        });
        // A page that moved the wrong way is refused after the fact, with the position changed.
        const inverted = reply.error?.code === "page_direction_inverted";
        assert.ok(reply.ok || inverted, JSON.stringify(reply.error));
        const scroll = (reply.data?.scroll ?? {
          strategy: item.strategy,
          moved: true,
          directionMatched: false,
          axErrors: reply.error?.message,
        }) as ScrollReport;
        await Bun.sleep(400);
        const after = (await state())[
          item.which === "rows" ? "scroll" : "plain"
        ];
        const horizontal =
          item.direction === "left" || item.direction === "right";
        const delta = horizontal ? after.x - before.x : after.y - before.y;
        // "Toward the end" is down/right; a non-flipped document's y origin is at the bottom.
        const towardEnd =
          item.direction === "down" || item.direction === "right";
        const visualDelta = !horizontal && !after.flipped ? -delta : delta;
        const actualDirectionMatched =
          delta === 0 || visualDelta > 0 === towardEnd;
        const row = {
          kind: "page",
          area: item.which,
          flipped: after.flipped,
          direction: item.direction,
          requestedStrategy: item.strategy,
          strategy: scroll.strategy,
          axErrors: scroll.axErrors,
          fixtureDeltaPoints: delta,
          visiblePoints: horizontal ? after.visibleWidth : after.visibleHeight,
          moved: delta !== 0,
          actualDirectionMatched,
          reportedDirectionMatched: scroll.directionMatched,
          reportedDeltaPoints: scroll.deltaPoints,
        };
        scrollTable.push(row);
        // The report must agree with what the fixture saw, whatever the route did.
        assert.equal(scroll.moved, delta !== 0, JSON.stringify(row));
        assert.equal(
          scroll.directionMatched,
          actualDirectionMatched,
          JSON.stringify(row),
        );
        if (scroll.strategy === "scroll_bar") {
          assert.ok(actualDirectionMatched && delta !== 0, JSON.stringify(row));
          assert.ok(
            Math.abs(Math.abs(delta) - (row.visiblePoints - 10)) <= 4,
            `one page minus 10 pt: ${JSON.stringify(row)}`,
          );
        }
        return row;
      },
    );

  await focusKept("pages");
  // ---- Wheel comparison (the approximate fallback) ----
  await check("wheel scroll comparison (approximate, background)", async () => {
    await resetScroll("rows");
    const o = await observe();
    const target = area(o, "Rows scroll area");
    await ok("macos_scroll", {
      observationId: o.observationId,
      elementId: target.elementId,
      direction: "down",
      amount: 300,
    });
    const settled = await until(
      state,
      (s) => s.scroll.y > 0,
      "wheel moved",
      3000,
    ).catch(() => undefined);
    await Bun.sleep(800);
    const y = (await state()).scroll.y;
    const row = {
      kind: "wheel",
      requestedPoints: 300,
      fixtureDeltaPoints: y,
      moved: settled !== undefined,
    };
    scrollTable.push(row);
    return row;
  });

  await focusKept("wheel scroll");
  // ---- Error cases ----
  await check(
    "position on an element outside any scroll area is refused",
    async () => {
      const o = await observe();
      const field = find(o, (item) => item.role === "AXTextField", "field");
      return refused(
        "macos_scroll_to",
        {
          observationId: o.observationId,
          elementId: field.elementId,
          mode: "position",
          vertical: 0.5,
        },
        "not_scrollable",
      );
    },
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
    async () => {
      listing = await ok("macos_menu", { action: "list", app: app() });
      await writeFile(
        resolve(dir, "menu-list.json"),
        JSON.stringify(listing, null, 2),
      );
      const items = listing.items as {
        path: string[];
        enabled?: boolean;
        shortcut?: string;
        hasSubmenu: boolean;
      }[];
      const get = (...path: string[]) => {
        const found = items.find(
          (item) => item.path.join(" > ") === path.join(" > "),
        );
        assert.ok(found, `missing ${path.join(" > ")}`);
        return found;
      };
      assert.equal(listing.background, true);
      assert.ok(
        !items.some((item) => item.path[0] === "Apple"),
        "Apple menu omitted",
      );
      assert.equal(get("Actions", "Delegate Command").shortcut, "cmd+j");
      assert.equal(get("Actions", "Delegate Command").enabled, true);
      assert.equal(
        get("Actions", "Window Command").enabled,
        false,
        "window command disabled in background",
      );
      assert.equal(get("Actions", "Disabled Command").enabled, false);
      assert.equal(get("Actions", "Disabled Command").shortcut, "alt+cmd+d");
      assert.equal(get("Actions", "Context Command").shortcut, "shift+cmd+y");
      assert.equal(get("Actions", "Arrow Command").shortcut, "ctrl+cmd+right");
      assert.equal(
        get("Actions", "More", "Nested Command").shortcut,
        "alt+cmd+n",
      );
      assert.equal(get("Actions", "More").hasSubmenu, true);
      return {
        count: items.length,
        upperKey: get("Actions", "Upper Key Command").shortcut,
        truncated: listing.truncated,
      };
    },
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
    await check(`menu invoke ${item.path.join(" > ")}`, async () => {
      if (item.before) await fixtureCommand(item.before);
      const count = (await state()).invocations.length;
      const o = await observe();
      const args = {
        action: "invoke",
        observationId: o.observationId,
        path: item.path,
      };
      let report: unknown;
      if (item.error) report = await refused("macos_menu", args, item.error);
      else report = (await ok("macos_menu", args)).menu;
      if (item.error === "menu_item_not_found")
        assert.match(
          String((report as { message?: string }).message),
          /in "Actions"\. Its items: .*Delegate Command \| Window Command/,
        );
      await Bun.sleep(400);
      const ran = await invocationsSince(count);
      if (item.before) await fixtureCommand("context off");
      const row = {
        kind: "invoke",
        path: item.path.join(" > "),
        expected: item.ran ?? item.error,
        report,
        ran: ran.map((entry) => entry.name),
        ranWhileActive: ran.some((entry) => entry.active),
      };
      menuTable.push(row);
      if (item.ran) {
        assert.deepEqual(row.ran, [item.ran]);
        assert.equal(
          row.ranWhileActive,
          false,
          "ran without activating the app",
        );
        assert.equal((report as Record<string, unknown>).appActivated, false);
      } else assert.deepEqual(row.ran, [], "nothing ran");
      return row;
    });

  await focusKept("menu invocation");
  // ---- press_key mapped to menu commands ----
  const upperKeyShortcut = (
    listing.items as { path: string[]; shortcut?: string }[] | undefined
  )?.find(
    (item) => item.path.join(" > ") === "Actions > Upper Key Command",
  )?.shortcut;
  const keyCases: { key: string; ran?: string; error?: string }[] = [
    { key: "cmd+j", ran: "delegate" },
    { key: "ctrl+cmd+right", ran: "arrow" },
    { key: "cmd+alt+n", ran: "nested" },
    { key: "cmd+shift+k", ran: "upperKey" },
    { key: "cmd+k", error: "shortcut_requires_foreground" },
    { key: "cmd+u", error: "shortcut_disabled" },
    { key: "cmd+shift+u", error: "shortcut_disabled" },
    { key: "cmd+alt+d", error: "shortcut_disabled" },
  ];
  for (const item of keyCases)
    await check(`press_key ${item.key} in the background`, async () => {
      const count = (await state()).invocations.length;
      const field = (await state()).field;
      const o = await observe();
      const args = {
        observationId: o.observationId,
        delivery: "background",
        key: item.key,
      };
      let report: unknown;
      if (item.error)
        report = await refused("macos_press_key", args, item.error);
      else report = await ok("macos_press_key", args);
      await Bun.sleep(400);
      const after = await state();
      const ran = after.invocations.slice(count).map((entry) => entry.name);
      const row = {
        kind: "press_key",
        key: item.key,
        expected: item.ran ?? item.error,
        report,
        ran,
        fieldChanged: after.field !== field,
        upperKeyShortcut,
      };
      menuTable.push(row);
      if (item.ran) {
        assert.deepEqual(ran, [item.ran]);
        assert.equal((report as Record<string, unknown>).route, "menu");
      } else assert.deepEqual(ran, []);
      assert.equal(row.fieldChanged, false);
      return row;
    });

  await focusKept("press_key");
  // ---- Menu commands and shortcuts without an observation (docs/features/tool-loop.md, 14) ----
  const ranAfter = async (count: number, name: string) =>
    until(
      () => invocationsSince(count),
      (value) => value.some((entry) => entry.name === name),
      `${name} ran`,
    );
  await check(
    "a menu command runs with app and no observation, and returns the next one",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      assert.equal(data.implicitObservation, true, JSON.stringify(data));
      assert.equal(String(data.observationId).length, 36);
      return data;
    },
  );
  await check(
    "a placeholder observationId with app counts as none",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_menu", {
        action: "invoke",
        app: app(),
        observationId: "x",
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      assert.equal(data.implicitObservation, true);
      return data;
    },
  );
  await check(
    "a menu command's shortcut runs with app and no observation",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_press_key", { app: app(), key: "cmd+j" });
      await ranAfter(count, "delegate");
      assert.equal(data.implicitObservation, true);
      assert.deepEqual((data.shortcut as { pressedAs?: string[] }).pressedAs, [
        "Actions",
        "Delegate Command",
      ]);
      return data;
    },
  );
  // Only a session that never looked at the app needs an observe for a plain key (BENCHMARK
  // item 103): a second client is a new session.
  await check(
    "a plain key in a session that never looked at the app is refused before sending",
    async () => {
      const fresh = await connectSession("ax-actions-fresh");
      try {
        const before = await state();
        const reply = await callOn(fresh, "macos_press_key", {
          app: app(),
          key: "return",
        });
        assert.equal(
          reply.error?.code,
          "observation_required",
          JSON.stringify(reply),
        );
        assert.match(String(reply.error?.message), /has not looked at/);
        await Bun.sleep(300);
        const after = await state();
        assert.equal(after.field, before.field);
        assert.equal(after.invocations.length, before.invocations.length);
        return reply.error;
      } finally {
        await fresh.close();
      }
    },
  );
  // Only a look the model saw counts (review of 354cadd): a refused command's implicit read does not.
  await check(
    "a refused observation-free command's own read is no look for a plain key",
    async () => {
      const fresh = await connectSession("ax-actions-implicit");
      try {
        const menu = await callOn(fresh, "macos_menu", {
          action: "invoke",
          app: app(),
          path: ["Actions", "Disabled Command"],
        });
        assert.equal(
          menu.error?.code,
          "menu_item_disabled",
          JSON.stringify(menu),
        );
        const key = await callOn(fresh, "macos_press_key", {
          app: app(),
          key: "return",
        });
        assert.equal(
          key.error?.code,
          "observation_required",
          JSON.stringify(key),
        );
        assert.match(String(key.error?.message), /has not looked at/);
        return key.error;
      } finally {
        await fresh.close();
      }
    },
  );
  // A window that moved (or opened) since the look takes the key where the model did not see it.
  await check(
    "a plain key waits for a look when the focused window moved since the last one",
    async () => {
      const o = await observe();
      const before = await state();
      await fixtureCommand("movewindow 40");
      try {
        const error = await refused(
          "macos_press_key",
          { app: app(), key: "x" },
          "observation_required",
        );
        assert.match(
          String(error?.message),
          /focused window is not one your last look showed/,
        );
        assert.match(
          String(error?.message),
          new RegExp(String(o.observationId)),
        );
        await Bun.sleep(300);
        assert.equal((await state()).field, before.field);
        return error;
      } finally {
        await fixtureCommand("movewindow -40");
        await observe();
      }
    },
  );
  // After an earlier look and a confirmed action, the key runs on a fresh implicit observation
  // (smoke-3 0810415c: LibreOffice ctrl+2 right after a menu command).
  await check(
    "a plain key after an earlier look and a confirmed action runs on a fresh implicit observation",
    async () => {
      await fixtureCommand("field ");
      const click = await clickFieldByCapture();
      assert.equal(
        (click.effect as { kind?: string } | undefined)?.kind,
        "changed",
      );
      const data = await ok("macos_press_key", { app: app(), key: "x" });
      assert.equal(data.implicitObservation, true, JSON.stringify(data));
      const after = await until(
        state,
        (value) => value.field === "x",
        "x typed",
      );
      return {
        implicitObservation: data.implicitObservation,
        field: after.field,
      };
    },
  );
  // A plain key with only the app runs on the look the session just took (BENCHMARK item 103:
  // smoke-3 0a2e43bf pressed Return, fbb548ca Escape, right after a screenshot).
  await check(
    "a plain key with only the app runs on the screenshot just taken",
    async () => {
      await fixtureCommand("field ");
      const o = await observe();
      const windowId = (o as unknown as { windows: { windowId: number }[] })
        .windows[0].windowId;
      const shot = await call("macos_screenshot", { app: app(), windowId });
      const text = (
        (shot.data?.content as { type: string; text?: string }[] | undefined) ??
        []
      ).find((item) => item.type === "text")?.text;
      const captureId = (
        shot.data?.captureId ? shot.data : JSON.parse(text ?? "{}")
      ).captureId as string;
      const data = await ok("macos_press_key", { app: app(), key: "x" });
      assert.equal(data.usedObservation, captureId, JSON.stringify(data));
      const after = await until(
        state,
        (value) => value.field === "x",
        "x typed",
      );
      return { usedObservation: data.usedObservation, field: after.field };
    },
  );
  // A screenshot's captureId authorizes one action and brings back no next observation. A click
  // on the field moves keyboard focus to it (a confirmed change), so the field gives up focus
  // first. `right` moves the click that many points right of the field's centre (450: the blank
  // area right of the checkbox, inside the 760-point window, where a click changes nothing).
  async function clickFieldByCapture(
    extra: Record<string, unknown> = {},
    right = 0,
  ) {
    if (right === 0) await fixtureCommand("blur");
    const o = await observe();
    const field = find(o, (item) => item.role === "AXTextField", "field");
    const windowId = (o as unknown as { windows: { windowId: number }[] })
      .windows[0].windowId;
    const reply = await call("macos_screenshot", { app: app(), windowId });
    const text = (
      (reply.data?.content as { type: string; text?: string }[] | undefined) ??
      []
    ).find((item) => item.type === "text")?.text;
    const shot = (
      reply.data?.captureId ? reply.data : JSON.parse(text ?? "{}")
    ) as {
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
      bounds: { x: number; y: number; width: number; height: number };
    };
    const bounds = field.bounds as NonNullable<typeof field.bounds>;
    return ok("macos_click", {
      observationId: shot.captureId,
      ...extra,
      x:
        ((bounds.x + bounds.width / 2 + right - shot.bounds.x) *
          shot.pixelWidth) /
        shot.bounds.width,
      y:
        ((bounds.y + bounds.height / 2 - shot.bounds.y) * shot.pixelHeight) /
        shot.bounds.height,
    });
  }
  await check(
    "after an action without a next observation, an observation-free command waits for a look",
    async () => {
      // A click on the blank area shows no confirmed change, so its outcome is not known.
      await clickFieldByCapture({}, 450);
      const count = (await state()).invocations.length;
      const error = await refused(
        "macos_menu",
        { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
        "observation_required",
      );
      await Bun.sleep(300);
      assert.equal((await state()).invocations.length, count);
      await observe();
      await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      return error;
    },
  );
  // A dispatched action whose effect was read from the app (focus moved to the field) has a known
  // outcome: no look is needed, and nothing calls it a failure (smoke-2 258922d0).
  await check(
    "a screenshot-ID click with a confirmed effect leaves no look gate",
    async () => {
      const click = await clickFieldByCapture();
      assert.equal(
        (click.effect as { kind?: string } | undefined)?.kind,
        "changed",
        JSON.stringify(click.effect),
      );
      const count = (await state()).invocations.length;
      await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      return { effect: click.effect };
    },
  );
  await check(
    "the look gate's refusal names why the app needs a look",
    async () => {
      await clickFieldByCapture({}, 450);
      const error = await refused(
        "macos_menu",
        { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
        "observation_required",
      );
      assert.match(String(error?.message), /screenshot's captureId/);
      assert.doesNotMatch(String(error?.message), /failed after sending/);
      await observe();
      return error;
    },
  );
  // includeScreenshot's paired read is that look (docs/features/tool-loop.md, section 15).
  await check(
    "an action's own screenshot counts as the look an observation-free command waits for",
    async () => {
      // On the blank area: without its screenshot this click would leave a look gate.
      const data = await clickFieldByCapture({ includeScreenshot: true }, 450);
      assert.equal(String(data.observationId).length, 36, JSON.stringify(data));
      const count = (await state()).invocations.length;
      await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      return { screenshot: data.screenshot };
    },
  );
  // Looking for a menu item sends nothing to the app (BENCHMARK item 104: VS Code 982d12a5).
  await check("a wrong menu path leaves the look gate as it was", async () => {
    await observe();
    const count = (await state()).invocations.length;
    const error = await refused(
      "macos_menu",
      { action: "invoke", app: app(), path: ["Actions", "No Such Command"] },
      "menu_item_not_found",
    );
    await ok("macos_menu", {
      action: "invoke",
      app: app(),
      path: ["Actions", "Delegate Command"],
    });
    await ranAfter(count, "delegate");
    return error;
  });
  // Electron writes a chord an NSMenu cannot hold into the title (BENCHMARK item 105: VS Code's
  // "Color Theme [⌘K ⌘T]"): the path names the item without it, and the chord is its shortcut.
  await check(
    "a menu path names an item without the chord its title carries",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Chord Command"],
      });
      await ranAfter(count, "chord");
      return data.menu;
    },
  );
  await check(
    "a chord in a menu title runs as that item's shortcut without an observation",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_press_key", {
        app: app(),
        key: "cmd+k cmd+j",
      });
      assert.deepEqual((data.shortcut as { pressedAs?: string[] }).pressedAs, [
        "Actions",
        "Chord Command [⌘K ⌘J]",
      ]);
      await ranAfter(count, "chord");
      return data.shortcut;
    },
  );
  // The menu command itself, never key events: foreground delivery does not apply, so the app
  // is not activated and the command runs as an AX press (review of f6158fc).
  await check(
    "an observation-free shortcut presses its menu command, also with delivery foreground",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_press_key", {
        app: app(),
        key: "cmd+j",
        delivery: "foreground",
      });
      const ran = await ranAfter(count, "delegate");
      const entry = ran.find((item) => item.name === "delegate");
      assert.equal(entry?.active, false, JSON.stringify(entry));
      assert.equal(data.deliveryUpgrade, undefined, JSON.stringify(data));
      return { data, entry };
    },
  );
  // The item the chord matched, not its title: an Option alternate shares its primary's title
  // (Keynote's two "New…"; review of e51d009).
  await check(
    "an observation-free shortcut of an Option alternate presses the alternate",
    async () => {
      const count = (await state()).invocations.length;
      const data = await ok("macos_press_key", {
        app: app(),
        key: "cmd+alt+t",
      });
      const ran = await ranAfter(count, "twinAlternate");
      assert.equal(
        ran.some((entry) => entry.name === "twin"),
        false,
        JSON.stringify(ran),
      );
      return { shortcut: data.shortcut, ran: ran.map((entry) => entry.name) };
    },
  );
  // The item is read again just before the press: the fixture renames Swap Command while the
  // implicit observation runs, between the chord's match and the press (review of f801bc2).
  await check(
    "an observation-free shortcut whose menu item changed before the press presses nothing",
    async () => {
      await fixtureCommand("swap arm");
      try {
        const count = (await state()).invocations.length;
        const error = await refused(
          "macos_press_key",
          { app: app(), key: "cmd+shift+e" },
          "menu_changed",
        );
        await Bun.sleep(300);
        const ran = await invocationsSince(count);
        assert.equal(ran.length, 0, JSON.stringify(ran));
        return error;
      } finally {
        await fixtureCommand("swap restore");
      }
    },
  );
  await check(
    "a batch that stops after a dispatched step leaves an observation-free command waiting for a look",
    async () => {
      const o = await observe();
      const field = find(o, (item) => item.role === "AXTextField", "field");
      // The first step is dispatched, then its expectation is unmet: the batch stops there.
      const raw = await call("macos_batch", {
        app: app(),
        observationId: o.observationId,
        steps: [
          {
            type: "click",
            elementId: field.elementId,
            expect: { window: { title: "No Such Window" }, timeoutMs: 0 },
          },
          { type: "click", elementId: field.elementId },
        ],
      });
      // An error reply without structuredContent carries the result as JSON text.
      const text = (raw.data?.content as { text?: string }[] | undefined)?.[0]
        ?.text;
      const reply = (text ? JSON.parse(text) : raw) as Reply;
      const batch = reply.data as {
        status?: string;
        requiresObservation?: boolean;
        steps?: { status: string }[];
      };
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(
        batch.steps?.[0]?.status,
        "dispatched",
        JSON.stringify(batch),
      );
      assert.equal(batch.requiresObservation, true, JSON.stringify(batch));
      const error = await refused(
        "macos_menu",
        { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
        "observation_required",
      );
      await observe();
      const count = (await state()).invocations.length;
      await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      return { batch: batch.status, error };
    },
  );
  // Pause and Stop come before the app's menus are read (review of f6158fc): with the app stopped
  // from the status menu, the shortcut is refused and its menus are never validated.
  await check(
    "an observation-free shortcut on an app the user stopped reads none of its menus",
    async () => {
      if (!foregroundAllowed) {
        skipped.push("stopped app shortcut (opens the status menu)");
        return { skipped: true };
      }
      const menuTool = resolve(dir, "menu");
      execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuTool], {
        cwd: root,
        stdio: "pipe",
      });
      const worker = Number((await ok("macos_permissions")).pid);
      // The fixture keeps the last 200 validations: start from none, and from a quiet menu
      // (AppKit validates a menu at most about once per second).
      await fixtureCommand("clear");
      await Bun.sleep(1200);
      const validations = async () =>
        ((await state()) as { validations?: unknown[] }).validations?.length ??
        0;
      const before = await validations();
      const pressed = JSON.parse(
        spawnSync(
          menuTool,
          [
            "menu",
            String(worker),
            "AX Actions Fixture",
            "Stop using AX Actions Fixture",
          ],
          { encoding: "utf8" },
        ).stdout || "{}",
      );
      assert.equal(pressed.ok, true, JSON.stringify(pressed).slice(0, 300));
      // The menu's action runs after the press returns: wait until the Stop is in force (an
      // observe reads no menus).
      const stoppedNow = async () =>
        (await call("macos_observe", { app: app(), limit: 1 })).error?.code;
      try {
        await until(
          stoppedNow,
          (code) => code === "app_stopped_by_user",
          "Stop in force",
        );
        const error = await refused(
          "macos_press_key",
          { app: app(), key: "cmd+j" },
          "app_stopped_by_user",
        );
        await Bun.sleep(300);
        assert.equal(await validations(), before);
        return error;
      } finally {
        await call("turn_ended");
        await until(stoppedNow, (code) => code === undefined, "Stop cleared");
      }
    },
  );
  // A window arrangement returns no observation: an observation-free command waits for a look,
  // as after an action (review of e51d009).
  await check(
    "after a window arrangement, an observation-free command waits for a look",
    async () => {
      const o = await observe();
      const windowId = (o as unknown as { windows: { windowId: number }[] })
        .windows[0].windowId;
      await ok("macos_window", { app: app(), operation: "raise", windowId });
      const error = await refused(
        "macos_menu",
        { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
        "observation_required",
      );
      await observe();
      const count = (await state()).invocations.length;
      await ok("macos_menu", {
        action: "invoke",
        app: app(),
        path: ["Actions", "Delegate Command"],
      });
      await ranAfter(count, "delegate");
      return error;
    },
  );
  await focusKept("observation-free menu commands");
  // ---- cua API ----
  await check(
    "cua scrollTo/scrollIntoView/scrollPage/getMenu/invokeMenu",
    async () => {
      const reply = await call("js", {
        code: `var fx = await cua.getApp(${JSON.stringify(app())});
const text = await fx.getAXState({ emit: false, disableDiffing: true });
const areaId = Number(text.match(/\\[(\\d+)\\] AXScrollArea[^\\n]*Rows scroll area/)[1]);
const rowId = Number(text.match(/\\[(\\d+)\\] AXStaticText[^\\n]*value="Row 7"/)[1]);
const position = await fx.scrollTo(areaId, { vertical: 0.6 });
const reveal = await fx.scrollIntoView(rowId);
const page = await fx.scrollPage(areaId, "d");
const menu = await fx.getMenu({ menu: "Actions", emit: false });
const invoked = await fx.invokeMenu("Actions > More > Nested Command");
nodeRepl.write("AXA" + JSON.stringify({ position, reveal, page, menu, invoked }));`,
      });
      const texts = (
        (reply.data?.content as
          | { type: string; text?: string }[]
          | undefined) ?? []
      )
        .filter((item) => item.type === "text")
        .map((item) => item.text ?? "");
      const raw = texts.find((text) => text.startsWith("AXA"));
      assert.ok(
        raw,
        JSON.stringify({
          reply: reply.error,
          texts: texts.map((t) => t.slice(0, 400)),
        }),
      );
      const result = JSON.parse(raw.slice(3));
      assert.equal(result.position.withinTolerance, true);
      assert.equal(result.reveal.strategy, "scroll_to_visible");
      assert.equal(result.page.strategy, "scroll_bar");
      assert.ok(
        String(result.menu).includes("Delegate Command  cmd+j"),
        result.menu,
      );
      assert.ok(String(result.menu).includes("[disabled]"));
      assert.equal(result.invoked.appActivated, false);
      return {
        menuText: result.menu,
        positionAchieved: result.position.achieved,
        reveal: result.reveal.strategy,
      };
    },
  );

  await focusKept("cua API");
  // ---- Rejected validation strategies, measured from a separate AX client ----
  await check(
    "strategy comparison: menu validation without activation",
    async () => {
      // The worker's own menu route must never have started menu tracking (an open menu).
      const tracking = (await state()).menuEvents.filter(
        (event) => event.event === "beginTracking",
      );
      assert.deepEqual(tracking, [], "worker menu routes opened no menu");
      const output = JSON.parse(
        execFileSync(
          probe,
          [
            String(fixturePid),
            statePath,
            ...(foregroundAllowed ? ["--foreground"] : []),
          ],
          { encoding: "utf8", timeout: 60000 },
        ),
      );
      if (output.trusted !== true) {
        menuTable.push({
          kind: "validation-strategies",
          blocked: "The test process has no Accessibility grant",
        });
        return { blocked: true };
      }
      for (const row of output.strategies)
        menuTable.push({ kind: "validation-strategy", ...row });
      for (const row of output.strategies) {
        if (row.skipped) {
          skipped.push(
            `menu strategy "${row.strategy}" ${foregroundSkipReason}`,
          );
          continue;
        }
        assert.equal(
          row.frontmostChanged,
          false,
          `${row.strategy} moved focus`,
        );
        assert.equal(
          row.fixtureWindowRaised,
          false,
          `${row.strategy} raised the window`,
        );
        assert.equal(
          row.fixtureActivated,
          false,
          `${row.strategy} activated the app`,
        );
        assert.equal(
          row.commandRan,
          false,
          `${row.strategy} ran the window command`,
        );
      }
      return output.strategies;
    },
  );

  await focusKept("validation strategies");
  // ---- Disturbance ----
  await check(
    "the fixture never became active and the user's state was kept",
    async () => {
      const final = await ok("macos_permissions");
      const fixture = await state();
      const elapsed = (Date.now() - started) / 1000;
      const pointerSame =
        JSON.stringify(final.hardwarePointer) ===
        JSON.stringify(baseline.hardwarePointer);
      const userMovedPointer =
        Number(final.secondsSinceUserPointerMove) < elapsed;
      const detail = {
        fixtureActiveAtEnd: fixture.active,
        anyInvocationWhileActive: fixture.invocations.some(
          (entry) => entry.active,
        ),
        frontmost: {
          suiteStart: suiteStart.frontmostPid,
          afterFixtureLaunch: baseline.frontmostPid,
          after: final.frontmostPid,
          fixturePid,
        },
        pointer: {
          before: baseline.hardwarePointer,
          after: final.hardwarePointer,
          unchanged: pointerSame,
          userMovedDuringRun: userMovedPointer,
        },
        menuTrackingAtEnd: fixture.tracking,
      };
      assert.equal(fixture.active, false);
      assert.equal(detail.anyInvocationWhileActive, false);
      assert.notEqual(final.frontmostPid, fixturePid);
      // Fails when a test app took the foreground; a switch by the user is reported instead.
      const focus = assertUserFocusKept(userFront, "suite end");
      Object.assign(detail.frontmost, {
        user: userFront,
        end: focus.after,
        userSwitched: focus.userSwitched,
      });
      // Only the user can move the hardware pointer here; nothing in this suite posts pointer moves.
      assert.ok(
        pointerSame || userMovedPointer,
        JSON.stringify(detail.pointer),
      );
      return detail;
    },
  );
  passed = checks.every((item) => item.ok);
} catch (error) {
  checks.push({
    name: "suite",
    ok: false,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  await call("turn_ended").catch(() => undefined);
  await client.close().catch(() => undefined);
  if (fixturePid > 0) {
    try {
      const command = execFileSync(
        "ps",
        ["-p", String(fixturePid), "-o", "command="],
        { encoding: "utf8" },
      );
      if (command.includes(fixtureApp) && command.includes(dir))
        process.kill(fixturePid, "SIGTERM");
    } catch {}
  }
  const shutdown = await queryWorker("shutdown_if_idle", socket).catch(
    (error) => String(error),
  );
  await Bun.sleep(300);
  const counts = {
    passed: checks.filter((item) => item.ok).length,
    failed: checks.filter((item) => !item.ok).length,
  };
  const os = execFileSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
  }).trim();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        passed,
        blocked,
        counts,
        skipped,
        foregroundAllowed,
        focus: { user: userFront, records: focusRecords },
        environment: { macOS: os, worker: workerApp, fixture: fixtureApp },
        scrollTable,
        menuTable,
        checks,
        calls,
        shutdown,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed,
      blocked,
      counts,
      skipped,
      artifact: resolve(dir, "result.json"),
    }),
  );
  process.exit(passed ? 0 : 1);
}
