import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";

type PopupNode = {
  ownerPid?: number;
  content?: string;
  truncated?: boolean;
  attributes?: { attribute: string; error: number; text?: string }[];
  childrenError?: number;
  children?: PopupNode[];
};

// kAXErrorAttributeUnsupported and kAXErrorNoValue mean the attribute is absent, not unread.
const AX_ABSENT = new Set([-25205, -25212]);
const axAnswered = (code: number | undefined) =>
  code === 0 || (code !== undefined && AX_ABSENT.has(code));

// Collects the popup's exposed text. False means a read was cut short or failed, so absence of
// text from this tree proves nothing.
function collectPopupText(node: PopupNode, texts: string[]): boolean {
  if (node.content !== undefined || node.truncated === true) return false;
  if (!node.attributes || !axAnswered(node.childrenError)) return false;
  for (const row of node.attributes) {
    if (!axAnswered(row.error)) return false;
    if (row.text) texts.push(row.text);
  }
  return (node.children ?? []).every((child) => collectPopupText(child, texts));
}

// VM only: the effect oracle is the fixture's tracking callback and its independently
// sampled WindowServer popup id, not the requested point or the returned route metadata.
export async function foregroundHover(suite: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  dir: typeof import("./native-actions.js").dir;
}) {
  const { observe, find, fixtureTime, eventsSince, ok, until, state, dir } =
    suite;
  const previous = frontmostApp();
  const before = (await ok("macos_permissions")).hardwarePointer as {
    x: number;
    y: number;
  };
  const fixturePid = (await state()).pid;
  assert.notEqual(
    previous.pid,
    fixturePid,
    "the fixture begins in the background",
  );
  const observed = await observe();
  const target = find(observed, "Hover always");
  const started = await fixtureTime();
  const result = await ok("macos_move", {
    observationId: observed.observationId,
    elementId: target.elementId,
    foreground: "lease",
    durationMs: 700,
  });
  const events = await until(
    () => eventsSince(started, ["hover_enter", "hover_move"]),
    (rows) =>
      rows.some((event) => event.view === "Hover always" && event.active),
    "active fixture tracking-area callback",
  );
  const route = result.pointerRoute as {
    hardwarePointerMoved?: boolean;
    pointerRestored?: boolean;
  };
  const lease = result.foregroundLease as {
    targetPid?: number;
    previousPid?: number;
    restored?: boolean;
  };
  assert.equal(route.hardwarePointerMoved, true);
  assert.equal(route.pointerRestored, true);
  assert.equal(lease.targetPid, fixturePid);
  assert.equal(lease.previousPid, previous.pid);
  assert.equal(lease.restored, true);
  const pointerAfter = await until(
    async () =>
      (await ok("macos_permissions")).hardwarePointer as {
        x: number;
        y: number;
      },
    (point) => Math.hypot(point.x - before.x, point.y - before.y) <= 1.5,
    "original pointer restored",
  );
  const frontAfter = await until(
    async () => frontmostApp(),
    (app) => app.pid === previous.pid,
    "original foreground app restored",
  );
  const firstHover = result.hover as { route?: string; appeared?: unknown };
  assert.equal(firstHover.route, "lease_pointer");
  assert.ok(Array.isArray(firstHover.appeared));

  const tooltipObservation = await observe();
  const tip = find(tooltipObservation, "Tool tip button");
  const probeBinary = resolve(dir, "hover-window-probe");
  const readyPath = resolve(dir, "hover-window-ready");
  const stopPath = resolve(dir, "hover-window-stop");
  const resultPath = resolve(dir, "hover-window-observations.json");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      resolve(import.meta.dir, "HoverWindowProbe.swift"),
      "-o",
      probeBinary,
    ],
    { stdio: "pipe" },
  );
  const pixelBinary = resolve(dir, "tooltip-window-ocr");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-parse-as-library",
      "-framework",
      "AppKit",
      "-framework",
      "ScreenCaptureKit",
      "-framework",
      "Vision",
      "-framework",
      "ImageIO",
      resolve(import.meta.dir, "TooltipWindowOCR.swift"),
      "-o",
      pixelBinary,
    ],
    { stdio: "pipe" },
  );
  const probe = Bun.spawn(
    [
      probeBinary,
      String(fixturePid),
      readyPath,
      stopPath,
      resultPath,
      pixelBinary,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  let tooltipResult: Record<string, unknown> = {};
  try {
    await until(
      async () => existsSync(readyPath),
      Boolean,
      "independent window probe ready",
    );
    tooltipResult = await ok("macos_move", {
      observationId: tooltipObservation.observationId,
      elementId: tip.elementId,
      foreground: "lease",
      durationMs: 8000,
    });
  } finally {
    await writeFile(stopPath, "stop");
    const exit = await probe.exited;
    assert.equal(
      exit,
      0,
      `independent window probe exited ${exit}: ${await new Response(probe.stderr).text()}`,
    );
  }
  // Check both the engine report and independent system readbacks before any tooltip-content
  // assertion can fail. These reads do not dispatch or retry the hover.
  const tooltipRoute = tooltipResult.pointerRoute as {
    hardwarePointerMoved?: boolean;
    pointerRestored?: boolean;
  };
  const tooltipLease = tooltipResult.foregroundLease as {
    targetPid?: number;
    previousPid?: number;
    restored?: boolean;
  };
  const finalPointer = await until(
    async () =>
      (await ok("macos_permissions")).hardwarePointer as {
        x: number;
        y: number;
      },
    (point) => Math.hypot(point.x - before.x, point.y - before.y) <= 1.5,
    "original pointer restored after tooltip",
  );
  const finalFront = await until(
    async () => frontmostApp(),
    (app) => app.pid === previous.pid,
    "foreground restored after tooltip",
  );
  await writeFile(
    resolve(dir, "hover-tooltip-restoration.json"),
    JSON.stringify(
      {
        previous,
        before,
        fixturePid,
        tooltipRoute,
        tooltipLease,
        finalPointer,
        finalFront,
      },
      null,
      2,
    ),
  );
  assert.equal(tooltipRoute.hardwarePointerMoved, true);
  assert.equal(tooltipRoute.pointerRestored, true);
  assert.equal(tooltipLease.targetPid, fixturePid);
  assert.equal(tooltipLease.previousPid, previous.pid);
  assert.equal(tooltipLease.restored, true);
  const tooltip = tooltipResult.hover as {
    help?: string;
    appeared?: { windowId?: number; text?: string[] }[];
    appearanceStatus?: string;
  };
  assert.equal(
    tooltip.help,
    "Fixture tool tip text",
    "the fixture's real AXHelp",
  );
  assert.equal(tooltip.appearanceStatus, "observed");
  assert.ok(Array.isArray(tooltip.appeared));
  const popupProbe = JSON.parse(await readFile(resultPath, "utf8")) as {
    samples: { windowId: number; layer: number; elapsedMs: number }[];
    queryFailures: number;
    timedOut: boolean;
    axDiagnostics?: {
      applicationChildren?: {
        children?: {
          axWindowId?: number;
          role?: string;
          popup?: PopupNode;
        }[];
      };
    }[];
    pixelProbe?: {
      outcome?: string;
      windowId?: number;
      pid?: number;
      ocrLines?: { text?: string }[];
    };
  };
  assert.equal(popupProbe.queryFailures, 0);
  assert.equal(popupProbe.timedOut, false);
  // Retain tracking, window, and restoration evidence even if the text assertion fails.
  await writeFile(
    resolve(dir, "hover-foreground-progress.json"),
    JSON.stringify(
      {
        previous,
        before,
        events,
        result,
        pointerAfter,
        frontAfter,
        tooltip,
        tooltipRoute,
        tooltipLease,
        popupProbe,
        finalPointer,
        finalFront,
      },
      null,
      2,
    ),
  );
  // docs/features/native-actions.md: a help tag's text comes from AX of that app only. Whether the
  // system exposes any is an OS fact, so two independent reads of the exact popup decide: AX says
  // what the engine must report, and exact-window OCR proves this popup is the fixture's tool tip.
  // macOS 27's AXHelpTag exposes no text, so there the engine must omit it, never substitute AXHelp.
  const expectedTip = "Fixture tool tip text";
  const appeared = (tooltip.appeared ?? []).filter((row) =>
    popupProbe.samples.some((sample) => sample.windowId === row.windowId),
  );
  assert.equal(
    appeared.length,
    1,
    `engine and probe must name one popup: ${JSON.stringify(tooltip.appeared)}`,
  );
  const popupRow = appeared[0];
  assert.ok(popupRow);
  const popupReads = (popupProbe.axDiagnostics ?? []).flatMap((diagnostic) =>
    (diagnostic.applicationChildren?.children ?? []).filter(
      (child) => child.axWindowId === popupRow.windowId && child.popup,
    ),
  );
  const popupSummary = JSON.stringify({
    windowId: popupRow.windowId,
    reads: popupReads.map((read) => ({
      role: read.role,
      owner: read.popup?.ownerPid,
      codes: read.popup?.attributes?.map((row) => row.error),
      childrenError: read.popup?.childrenError,
    })),
  });
  assert.ok(popupReads.length > 0, `no AX read of the popup: ${popupSummary}`);
  const axTexts: string[] = [];
  for (const read of popupReads) {
    assert.equal(read.role, "AXHelpTag", popupSummary);
    assert.equal(read.popup?.ownerPid, fixturePid, popupSummary);
    assert.ok(
      read.popup && collectPopupText(read.popup, axTexts),
      popupSummary,
    );
  }
  if (axTexts.length > 0) {
    assert.ok(
      popupRow.text?.some((text) => axTexts.includes(text)) &&
        popupRow.text.includes(expectedTip),
      `AX exposes popup text the engine did not report: ${popupSummary}`,
    );
  } else {
    assert.equal(
      popupRow.text,
      undefined,
      `AX exposes no popup text, so the engine must not supply any: ${popupSummary}`,
    );
  }
  const pixels = popupProbe.pixelProbe;
  assert.equal(pixels?.outcome, "captured", JSON.stringify(pixels?.outcome));
  assert.equal(pixels?.windowId, popupRow.windowId);
  assert.equal(pixels?.pid, fixturePid);
  assert.ok(
    pixels?.ocrLines?.some((line) => line.text?.includes(expectedTip)),
    `OCR of the exact popup did not read its tool tip (${pixels?.ocrLines?.length ?? 0} lines)`,
  );
  return {
    previous,
    before,
    events,
    result,
    pointerAfter,
    frontAfter,
    tooltip,
    popupProbe,
    finalPointer,
    finalFront,
  };
}

// Run independently of the foreground popup assertion, so a failure there does not mask JS coverage.
export async function explicitHoverJs(suite: {
  state: typeof import("./native-actions.js").state;
  client: typeof import("./native-actions.js").client;
}) {
  const { state, client } = suite;
  const fixturePid = (await state()).pid;
  const code = `
    var hoverApp = await cua.getApp(${JSON.stringify(String(fixturePid))});
    var hoverTree = await hoverApp.getAXState({emit:false, disableDiffing:true});
    var hoverLine = hoverTree.split("\\n").find(line => line.includes("Tool tip button"));
    if (!hoverLine) throw new Error("missing tooltip target in JS observation");
    var hoverRef = hoverLine.match(/@[^ ]+/)[0];
    var hoverValue = await hoverApp.hover(hoverRef, {pointerRoute:"pid", durationMs:100});
    nodeRepl.write("HOVER_RESULT:" + JSON.stringify(hoverValue));
  `;
  const js = await client.callTool({ name: "js", arguments: { code } });
  const jsText = js.content
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("\n");
  assert.equal(js.isError ?? false, false, jsText);
  const marker = jsText.match(/HOVER_RESULT:(\{[^\n]*\})/);
  assert.ok(marker, jsText);
  const jsResult = JSON.parse(marker[1]) as {
    hover?: { help?: string; route?: string };
  };
  assert.equal(jsResult.hover?.help, "Fixture tool tip text");
  assert.equal(jsResult.hover?.route, "per_process");
  return jsResult;
}
