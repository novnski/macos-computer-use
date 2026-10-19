// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/blockers.ts
// Drives dist/server.js and this checkout's worker (copied by stageTestWorker; stdio transport)
// against an included fixture app that presents an app-modal alert, an alert sheet, a document
// sheet, an open panel (remote view), a save sheet and a custom modal window. Protection is exercised with a stand-in guard
// app declared protected through MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS, and by refusals for real
// system agents that only resolve the process: no real security or permission prompt is raised,
// clicked or answered. Writes artifacts/blockers-<timestamp>/result.json.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  type FrontmostApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { endFixtureProcesses, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/blockers-${stamp}`);
await mkdir(dir, { recursive: true });
const fixtureId = "dev.novnski.macos-computer-use.fixture.blockers";
const guardId = `${fixtureId}.guard`;
const binary = resolve(root, "build/blockers-fixture");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/BlockersFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "pipe" },
);
async function bundle(name: string, id: string) {
  const contents = resolve(root, `build/${name}.app/Contents`);
  await mkdir(`${contents}/MacOS`, { recursive: true });
  await writeFile(
    `${contents}/Info.plist`,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>blockers-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await copyFile(binary, `${contents}/MacOS/blockers-fixture`);
  return resolve(root, `build/${name}.app`);
}
// A run that was stopped can leave its fixture behind with a panel open; in the long-lived test
// VM it then answered for the bundle ID and moved on the next suite's display change.
for (const name of ["Blockers Fixture", "Blockers Guard"])
  endFixtureProcesses(resolve(root, `build/${name}.app`));
const fixtureApp = await bundle("Blockers Fixture", fixtureId);
const guardApp = await bundle("Blockers Guard", guardId);

type Result = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Blocker = {
  kind: string;
  scope: string;
  ownerBundleId: string;
  ownerPid: number;
  windowId: number | null;
  parentWindowId?: number;
  title: string;
  message: string;
  buttons: string[];
  buttonElementIds?: string[];
  closeButton?: boolean;
  closeButtonElementId?: string;
  blocksTarget: boolean;
  agentMayDismiss: boolean;
  protected: boolean;
  reason: string;
  style?: string;
  remoteService?: { bundleId: string };
  filePanel?: boolean;
  defaultButton?: string;
  cancelButton?: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
type Element = {
  elementId: string;
  role: string;
  title: string;
  description?: string;
  parent?: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
  blockers?: Blocker[];
};

const env = {
  ...process.env,
  MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
  // One stable per-user worker path keeps a single Screen Recording approval for all suites.
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
} as Record<string, string>;
async function connect(name: string, extra: Record<string, string>) {
  const client = new Client({ name, version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env: { ...env, ...extra },
    }),
  );
  return client;
}
// The guard bundle is protected only for this client's worker; `plain` sees it as an ordinary app.
const client = await connect("blockers-e2e", {
  MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS: guardId,
});
const plain = await connect("blockers-e2e-plain", {});
// For this client the fixture counts as System Settings: its sheets are permission decisions,
// except a file chooser and the sheets attached to it (docs/features/tool-loop.md, 11ab).
const settingsLike = await connect("blockers-e2e-settings", {
  MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS: fixtureId,
});

const steps: Record<string, unknown>[] = [];
const checks: { name: string; pass: boolean; detail?: unknown }[] = [];
const check = (name: string, pass: boolean, detail?: unknown) => {
  checks.push({ name, pass, detail });
  if (!pass) console.error(`FAIL ${name} ${JSON.stringify(detail ?? "")}`);
  return pass;
};
async function call(
  name: string,
  args: Record<string, unknown> = {},
  via = client,
): Promise<Result & { images: number }> {
  const result = await via.callTool({ name, arguments: args });
  // A result without structuredContent (an SDK output-validation error, say) keeps its text.
  const structured = (result.structuredContent ?? {
    ok: !result.isError,
    error: result.isError
      ? {
          code: "no_structured_content",
          message: result.content
            .map((item) => (item.type === "text" ? item.text : item.type))
            .join("\n")
            .slice(0, 2000),
        }
      : undefined,
  }) as Result;
  const images = result.content.filter((item) => item.type === "image");
  steps.push({
    name,
    args,
    client: via === client ? "protected" : "plain",
    result: structured,
    images: images.length,
  });
  for (const image of images)
    if (image.type === "image" && name === "macos_screenshot")
      await writeFile(
        resolve(dir, `screenshot-${steps.length}.png`),
        Buffer.from(image.data, "base64"),
      );
  return { ...structured, images: images.length };
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  label: string,
  timeout = 8000,
): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await sleep(150);
  }
}
const statePath = resolve(dir, "fixture.json");
const guardPath = resolve(dir, "guard.json");
type FixtureState = {
  pid: number;
  mainClicks: number;
  secondClicks: number;
  responses: string[];
  presenting: string[];
  mainWindowNumber: number;
  active: boolean;
  activations?: number;
};
const state = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8").catch(() => "{}"));
const guardState = async () =>
  JSON.parse(await readFile(guardPath, "utf8").catch(() => "{}")) as {
    pid?: number;
    placed?: boolean;
    activations?: number;
    allowClicks?: number;
    denyClicks?: number;
    active?: boolean;
  };
const command = (text: string) => writeFile(`${statePath}.cmd`, text);
function windowOrder() {
  return JSON.parse(
    execFileSync(binary, ["--window-order"], { encoding: "utf8" }),
  ) as { frontmostPid: number; windows: { id: number; pid: number }[] };
}
async function observe(
  includeBlockers = false,
  windowId?: number,
): Promise<Observation> {
  // Open panels expose a large file browser; read the whole app, not the default 500 nodes.
  const result = await call("macos_observe", {
    app: fixtureId,
    includeBlockers,
    limit: 2000,
    ...(windowId ? { windowId } : {}),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data as unknown as Observation;
}
async function blockers(app?: string, via = client) {
  const result = await call("macos_blockers", app ? { app } : {}, via);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data as unknown as { blockers: Blocker[]; blocked: boolean };
}
let fixturePid = 0;
const own = (list: Blocker[]) =>
  list.filter((item) => item.ownerPid === fixturePid);
function button(observation: Observation, title: string) {
  const found = observation.elements.find(
    (item) => item.role === "AXButton" && item.title === title,
  );
  if (!found) throw new Error(`Button ${title} missing from observation`);
  return found;
}
async function present(
  name: string,
  kind: string,
  // Content the dialog fills in after it appears (an open panel's out-of-process view).
  ready: (blocker: Blocker) => boolean = () => true,
) {
  await command(name);
  await until(state, (value) => value.presenting?.includes(name), name);
  const report = await until(
    () => blockers(fixtureId),
    // AppKit can publish a deferred window to AX before the window server lists it.
    (value) =>
      own(value.blockers).some(
        (item) =>
          item.kind === kind &&
          typeof item.windowId === "number" &&
          ready(item as Blocker),
      ),
    `${name} detected as ${kind}`,
    15000,
  );
  return {
    report,
    blocker: own(report.blockers).find((item) => item.kind === kind) as Blocker,
  };
}
async function clickElement(title: string, expectError?: string) {
  // The fixture's own buttons are read from their window: a focused open panel's file browser
  // can fill the 2000-node observation before the other windows are reached.
  const fixtureWindows = (await state()) as unknown as {
    mainWindowNumber?: number;
    secondWindowNumber?: number;
  };
  const windowId =
    title === "Second Action"
      ? fixtureWindows.secondWindowNumber
      : title === "Main Action"
        ? fixtureWindows.mainWindowNumber
        : undefined;
  const observation = await observe(false, windowId);
  const target = button(observation, title);
  const result = await call("macos_click", {
    observationId: observation.observationId,
    elementId: target.elementId,
  });
  return {
    result,
    ok: expectError ? result.error?.code === expectError : result.ok,
    observationId: observation.observationId,
    elementId: target.elementId,
  };
}
async function clickPoint(x: number, y: number) {
  const observation = await observe();
  return call("macos_click", {
    observationId: observation.observationId,
    x,
    y,
  });
}
async function settle(label: string) {
  await command("dismiss");
  await until(
    state,
    (value) => (value.presenting ?? []).length === 0,
    `${label} dismissed`,
  );
  await until(
    () => blockers(fixtureId),
    (value) => own(value.blockers).length === 0,
    `${label} blockers cleared`,
  );
}
async function scenario(
  name: string,
  body: () => Promise<void>,
  options: { mayActivate?: boolean } = {},
) {
  try {
    await body();
  } catch (error) {
    check(
      `${name}: completed`,
      false,
      String(error instanceof Error ? error.stack : error),
    );
  } finally {
    await settle(name).catch((error) =>
      check(`${name}: cleanup`, false, String(error)),
    );
    // A foreground-only modal session may activate the fixture: record it and give the
    // foreground back, instead of reporting the expected activation as stolen focus.
    const front = frontmostApp();
    if (options.mayActivate && userFront && front.pid !== userFront.pid) {
      userSwitches.push({ label: name, activatedByModalSession: front });
      await call("macos_activate_app", { app: String(userFront.pid) }).catch(
        () => {},
      );
    } else focusKept(name);
  }
}
let userFront: FrontmostApp | undefined;
const userSwitches: unknown[] = [];
let focusTaken = false;
/** Fails only when a test app took the foreground; a user's own app switch is recorded. */
function focusKept(label: string) {
  if (!userFront) return;
  try {
    const kept = assertUserFocusKept(userFront, label);
    if (kept.userSwitched) {
      userSwitches.push({ label, after: kept.after });
      userFront = kept.after;
    }
  } catch (error) {
    focusTaken = true;
    check(`${label}: no test app took the foreground`, false, String(error));
  }
}

// AppKit modal sessions (NSAlert.runModal, NSOpenPanel.runModal, NSApp.runModal(for:)) can
// activate the fixture, and activation requests must never run while the user works. Those steps
// run only with MACOS_COMPUTER_USE_E2E_FOREGROUND=1 and are otherwise recorded as skipped.
const foreground = foregroundTests;
const skipped: { name: string; reason: string }[] = [];
async function foregroundOnly(name: string, body: () => Promise<void>) {
  if (foreground) return scenario(name, body, { mayActivate: true });
  skipped.push({ name, reason: foregroundSkipReason });
}
let outcome = "failed";
let failure: string | undefined;
let guardPid = 0;
let fixture: BackgroundApp | undefined;
let guardRun: BackgroundApp | undefined;
let frontBefore: FrontmostApp | undefined;
const opportunistic: Record<string, unknown> = {};
try {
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
  frontBefore = frontmostApp();
  userFront = frontBefore;
  fixture = await launchInBackground(
    fixtureApp,
    [statePath, dir],
    async () => (await state()).pid,
  );
  fixturePid = fixture.pid;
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

  await foregroundOnly("app-modal alert (NSAlert.runModal)", async () => {
    const { blocker } = await present("alert", "app_alert");
    check(
      "alert: classified",
      blocker.scope === "app" &&
        blocker.blocksTarget &&
        blocker.agentMayDismiss &&
        !blocker.protected &&
        blocker.style === "alert",
      blocker,
    );
    check(
      "alert: title, message and buttons",
      blocker.title === "Fixture Alert Title" &&
        blocker.message.includes("Fixture alert message body") &&
        ["Proceed", "Cancel"].every((item) => blocker.buttons.includes(item)),
      blocker,
    );
    check(
      "alert: window id",
      typeof blocker.windowId === "number" && blocker.windowId > 0,
      blocker.windowId,
    );
    const observed = await observe(true);
    // A modally run alert sits at the modal-panel window level, like Qt's dialogs (Anaconda's
    // sign-in dialog could not be captured, round 3 d2b53cf2): it is one of the app's windows now
    // (docs/features/tool-loop.md, section 12f).
    check(
      "alert: listed among the app's windows (modal-panel level)",
      observed.windows.some((item) => item.windowId === blocker.windowId),
      observed.windows.map((item) => item.windowId),
    );
    const listed = own(observed.blockers ?? []).find(
      (item) => item.kind === "app_alert",
    );
    check(
      "alert: observe includeBlockers maps button element IDs",
      (listed?.buttonElementIds ?? []).length >= 2,
      listed,
    );
    // Opt-in: ScreenCaptureKit must not run while macOS shows a capture consent prompt.
    if (
      process.env.MACOS_COMPUTER_USE_E2E_BLOCKER_SCREENSHOTS === "1" &&
      blocker.windowId
    )
      await call("macos_screenshot", {
        app: fixtureId,
        windowId: blocker.windowId,
      });
    const clicks = await state();
    const blocked = await clickElement("Second Action", "blocked_by_modal");
    const details = blocked.result.error?.details?.blockers as
      | Blocker[]
      | undefined;
    check(
      "alert: element click on another window refused with blocked_by_modal",
      blocked.ok && details?.[0]?.kind === "app_alert",
      blocked.result.error,
    );
    check(
      "alert: a dialog with Cancel gets no Escape guidance",
      !(blocked.result.error?.message ?? "").includes("Escape"),
      blocked.result.error?.message,
    );
    check(
      "alert: error message names the blocker",
      (blocked.result.error?.message ?? "").includes("Fixture Alert Title"),
      blocked.result.error?.message,
    );
    // A refusal that sent nothing leaves its observation and the look gate as they were (smoke-2,
    // a08d4ef6): the same observation is refused again for the same reason, and an
    // observation-free command is not sent to look first.
    const again = await call("macos_click", {
      observationId: blocked.observationId,
      elementId: blocked.elementId,
    });
    check(
      "alert: the refused click's observation still works",
      again.error?.code === "blocked_by_modal",
      again.error,
    );
    const free = await call("macos_menu", {
      action: "invoke",
      app: fixtureId,
      path: ["No Such Menu", "No Such Command"],
    });
    check(
      "alert: a refusal that sent nothing leaves no look gate",
      free.error !== undefined && free.error.code !== "observation_required",
      free.error,
    );
    const observation = await observe();
    const main = observation.windows.find(
      (item) => item.windowId === clicks.mainWindowNumber,
    );
    if (main && blocker.bounds) {
      const b = blocker.bounds;
      const corners = [
        [main.bounds.X + 30, main.bounds.Y + main.bounds.Height - 30],
        [
          main.bounds.X + main.bounds.Width - 30,
          main.bounds.Y + main.bounds.Height - 30,
        ],
        [main.bounds.X + 30, main.bounds.Y + 60],
      ].filter(
        ([x, y]) =>
          !(x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height),
      );
      if (corners.length) {
        const [x, y] = corners[0] as [number, number];
        const point = await clickPoint(x, y);
        check(
          "alert: coordinate click on the blocked main window refused",
          point.error?.code === "blocked_by_modal",
          point.error,
        );
      } else
        check(
          "alert: coordinate click on the blocked main window refused",
          false,
          "no uncovered point",
        );
    }
    await sleep(400);
    const unchanged = await state();
    check(
      "alert: blocked windows received nothing",
      unchanged.secondClicks === clicks.secondClicks &&
        unchanged.mainClicks === clicks.mainClicks,
      unchanged,
    );
    const proceed = await clickElement("Proceed");
    check(
      "alert: clicking the alert's own button works",
      proceed.ok,
      proceed.result.error,
    );
    await until(
      state,
      (value) => value.responses.includes("alert:Proceed"),
      "alert answered",
    );
    check("alert: fixture recorded Proceed", true);
  });

  await scenario("alert sheet", async () => {
    const { blocker } = await present("alertsheet", "app_sheet");
    check(
      "alert sheet: not a file panel",
      (blocker as { filePanel?: boolean }).filePanel === undefined,
      blocker,
    );
    const current = await state();
    check(
      "alert sheet: classified",
      blocker.scope === "window" &&
        blocker.style === "alert" &&
        blocker.blocksTarget &&
        blocker.agentMayDismiss,
      blocker,
    );
    check(
      "alert sheet: title, message, buttons",
      blocker.title === "Fixture Sheet Alert" &&
        blocker.message.includes("Fixture sheet alert body") &&
        ["Sheet OK", "Sheet Cancel"].every((item) =>
          blocker.buttons.includes(item),
        ),
      blocker,
    );
    check(
      "alert sheet: parent window is the main window",
      blocker.parentWindowId === current.mainWindowNumber,
      { parent: blocker.parentWindowId, main: current.mainWindowNumber },
    );
    const blocked = await clickElement("Main Action", "blocked_by_modal");
    check(
      "alert sheet: click in the sheet's parent window refused",
      blocked.ok &&
        (blocked.result.error?.details?.blockers as Blocker[])?.[0]?.kind ===
          "app_sheet",
      blocked.result.error,
    );
    const other = await clickElement("Second Action");
    check(
      "alert sheet: another window of the app still works",
      other.ok,
      other.result.error,
    );
    await until(
      state,
      (value) => value.secondClicks === current.secondClicks + 1,
      "second window click",
    );
    // The JavaScript API reports the same blockers and surfaces the refusal as an error string.
    const js = await client.callTool({
      name: "js",
      arguments: {
        code: `const app = await cua.getApp(${JSON.stringify(fixtureId)});
const found = await app.getBlockers({ emit: false });
const text = await app.getAXState({ emit: false, disableDiffing: true });
const id = Number(text.match(/\\[(\\d+)\\] AXButton "Main Action"/)[1]);
let error = "";
try { await app.click(id); } catch (caught) { error = String(caught); }
nodeRepl.write(JSON.stringify({ kinds: found.map((item) => item.kind), error }));`,
      },
    });
    const texts = (js.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? "");
    const line = texts
      .flatMap((item) => item.split("\n"))
      .find((item) => item.startsWith('{"kinds"'));
    const parsed = line
      ? (JSON.parse(line) as { kinds: string[]; error: string })
      : undefined;
    steps.push({
      name: "js getBlockers",
      result: parsed ?? texts.map((item) => item.slice(0, 400)),
    });
    check(
      "js: app.getBlockers reports the sheet",
      parsed?.kinds.includes("app_sheet") === true,
      parsed,
    );
    check(
      "js: blocked click throws blocked_by_modal naming the sheet",
      (parsed?.error ?? "").includes("blocked_by_modal") &&
        (parsed?.error ?? "").includes("Fixture Sheet Alert"),
      parsed?.error,
    );
    const unchanged = await state();
    check(
      "alert sheet: blocked main window received nothing",
      unchanged.mainClicks === current.mainClicks,
      unchanged.mainClicks,
    );
    const ok = await clickElement("Sheet OK");
    check(
      "alert sheet: clicking the sheet's own button works",
      ok.ok,
      ok.result.error,
    );
    await until(
      state,
      (value) => value.responses.includes("alertsheet:Sheet OK"),
      "sheet answered",
    );
  });

  await scenario("document sheet", async () => {
    const { blocker } = await present("sheet", "app_sheet");
    check(
      "document sheet: classified custom",
      blocker.style === "custom" &&
        blocker.message.includes("Fixture document sheet text") &&
        blocker.buttons.includes("Close Sheet"),
      blocker,
    );
    const observation = await observe();
    const close = button(observation, "Close Sheet");
    if (!close.bounds) throw new Error("Close Sheet has no bounds");
    const point = await call("macos_click", {
      observationId: observation.observationId,
      x: close.bounds.x + close.bounds.width / 2,
      y: close.bounds.y + close.bounds.height / 2,
    });
    check(
      "document sheet: coordinate click inside the sheet is dispatched",
      point.ok,
      point.error,
    );
    const answered = await until(
      state,
      (value) => value.responses.includes("sheet:closed"),
      "sheet closed by coordinate click",
      4000,
    ).then(
      () => true,
      () => false,
    );
    check(
      "document sheet: coordinate click reached the sheet's button",
      answered,
    );
  });

  await foregroundOnly("open panel (NSOpenPanel.runModal)", async () => {
    // The panel's buttons and file browser come from its service process, after the window.
    const { blocker } = await present(
      "open",
      "app_dialog",
      (item) => Boolean(item.remoteService) && item.buttons.length > 0,
    );
    check(
      "open panel: app-modal panel",
      blocker.scope === "app" &&
        blocker.style === "panel" &&
        blocker.blocksTarget &&
        blocker.title === "Open",
      blocker,
    );
    check(
      "open panel: message and buttons",
      blocker.message.includes("Fixture open panel") &&
        ["Cancel", "Open"].every((item) => blocker.buttons.includes(item)),
      blocker,
    );
    check(
      "open panel: out-of-process remote view detected",
      blocker.remoteService?.bundleId ===
        "com.apple.appkit.xpc.openAndSavePanelService",
      blocker.remoteService,
    );
    check(
      "open panel: file list is not read into the message",
      !blocker.message.includes("fixture.json") &&
        !blocker.message.includes("guard.json"),
      blocker.message,
    );
    const blocked = await clickElement("Second Action", "blocked_by_modal");
    check(
      "open panel: other windows refused",
      blocked.ok,
      blocked.result.error,
    );
    // The panel's buttons come from the blocker report: walking the whole app crossed into the
    // panel service's file browser for 15 s and could stop before reaching Cancel.
    const withBlockers = (
      await call("macos_observe", {
        app: fixtureId,
        includeBlockers: true,
        limit: 50,
      })
    ).data as unknown as Observation & { blockers?: Blocker[] };
    const panel = own(withBlockers.blockers ?? []).find(
      (item) => item.kind === "app_dialog",
    );
    const cancelId =
      panel?.buttonElementIds?.[panel.buttons.indexOf("Cancel")] ?? undefined;
    const cancel = await call("macos_click", {
      observationId: withBlockers.observationId,
      elementId: cancelId,
    });
    check("open panel: panel Cancel works", cancel.ok, cancel.error ?? panel);
    await until(
      state,
      (value) => value.responses.includes("open:cancel"),
      "open panel cancelled",
    );
  });

  // Login Items' "+" in System Settings: a file chooser sheet, and its Go to Folder sheet (⌘⇧G),
  // which was refused as a permission decision (smoke-1 on 6f91869, 92ee67c9).
  await foregroundOnly("Settings-like file chooser", async () => {
    await command("opensheet");
    await until(
      state,
      (value) => value.presenting?.includes("opensheet"),
      "open sheet",
    );
    const sheets = (value: { blockers: Blocker[] }) =>
      own(value.blockers).filter((item) => item.reason === "sheet_on_window");
    const listed = await until(
      () => blockers(fixtureId, settingsLike),
      (value) => sheets(value).some((item) => item.windowId !== null),
      "open sheet listed",
    );
    check(
      "Settings-like chooser: the open sheet is a file chooser, not a permission decision",
      sheets(listed).length === 1 &&
        sheets(listed)[0].filePanel === true &&
        sheets(listed)[0].protected === false,
      sheets(listed),
    );
    // A permission-worded sheet drawn inside the chooser's frame (on the second window, moved
    // over the main one) is never part of the chooser (review of d59fbd7).
    await command("permsheet");
    await until(
      state,
      (value) => value.presenting?.includes("permsheet"),
      "permission sheet",
    );
    const withPermission = await until(
      () => blockers(fixtureId, settingsLike),
      (value) => sheets(value).length >= 2,
      "permission sheet listed",
    );
    const permission = sheets(withPermission).find((item) =>
      item.message.includes("would like to access"),
    );
    check(
      "Settings-like chooser: a permission sheet inside the chooser stays protected",
      permission?.protected === true && permission.filePanel !== true,
      sheets(withPermission),
    );
    const secondWindow = (
      (await state()) as unknown as { secondWindowNumber?: number }
    ).secondWindowNumber;
    const permissionView = (
      await call(
        "macos_observe",
        { app: fixtureId, windowId: secondWindow, limit: 200 },
        settingsLike,
      )
    ).data as unknown as Observation;
    const allow = permissionView.elements.find(
      (item) => item.role === "AXButton" && item.title === "Allow",
    );
    const refusedAllow = await call(
      "macos_click",
      {
        observationId: permissionView.observationId,
        elementId: allow?.elementId,
      },
      settingsLike,
    );
    check(
      "Settings-like chooser: its Allow button is refused as security_dialog_protected",
      refusedAllow.error?.code === "security_dialog_protected",
      refusedAllow.error ?? allow,
    );
    await command("closepermsheet");
    await until(
      state,
      (value) => value.responses.includes("permsheet:closed"),
      "permission sheet closed",
    );
    // Without permission words, and no Go to Folder sheet either: a restart notice (Later / Quit &
    // Reopen), a secure code entry, and a plain code entry with OK and Cancel as its default and
    // cancel buttons (an old Go to Folder sheet's shape, drawn by the app itself) inside the
    // chooser stay protected (allow-list, reviews of 1eea602 and fc721cf).
    for (const [name, text, button, label] of [
      ["quitsheet", "needs to restart", "Quit & Reopen", "restart notice"],
      ["securesheet", "Enter the code", "OK", "secure code sheet"],
      [
        "codesheet",
        "one-time code",
        "OK",
        "plain code sheet with default and cancel buttons",
      ],
    ] as const) {
      await command(name);
      await until(state, (value) => value.presenting?.includes(name), name);
      const withSheet = await until(
        () => blockers(fixtureId, settingsLike),
        (value) => sheets(value).some((item) => item.message.includes(text)),
        `${name} listed`,
      );
      const detour = sheets(withSheet).find((item) =>
        item.message.includes(text),
      );
      check(
        `Settings-like chooser: a ${label} inside the chooser stays protected`,
        detour?.protected === true &&
          detour.filePanel !== true &&
          (name !== "codesheet" ||
            (detour.defaultButton === "OK" &&
              detour.cancelButton === "Cancel")),
        sheets(withSheet),
      );
      const view = (
        await call(
          "macos_observe",
          { app: fixtureId, windowId: secondWindow, limit: 200 },
          settingsLike,
        )
      ).data as unknown as Observation;
      const target = view.elements.find(
        (item) => item.role === "AXButton" && item.title === button,
      );
      const refusedButton = await call(
        "macos_click",
        { observationId: view.observationId, elementId: target?.elementId },
        settingsLike,
      );
      check(
        `Settings-like chooser: the ${label}'s ${button} button is refused as security_dialog_protected`,
        refusedButton.error?.code === "security_dialog_protected",
        refusedButton.error ?? target,
      );
      await command("closepermsheet");
      await until(
        state,
        (value) => value.responses.includes(`${name}:closed`),
        `${name} closed`,
      );
    }
    // Attached to the open panel itself, as its Go to Folder sheet is: a native field above a
    // scroll area that holds a secure field and Allow / Deny stays protected; the content views
    // are scanned for those signals (review of e0e7257).
    await command("contentsheet");
    await until(
      state,
      (value) => value.presenting?.includes("contentsheet"),
      "content sheet",
    );
    const openSheetId = sheets(listed)[0].windowId;
    const withContent = await until(
      () => blockers(fixtureId, settingsLike),
      (value) =>
        sheets(value).some((item) => item.message !== "Fixture open sheet"),
      "content sheet listed",
    );
    const trap = sheets(withContent).find(
      (item) => item.message !== "Fixture open sheet",
    );
    check(
      "Settings-like chooser: a field above a list with a secure field and Allow / Deny, attached to the chooser, stays protected",
      trap?.protected === true &&
        trap.filePanel !== true &&
        trap.parentWindowId === openSheetId,
      { trap, openSheetId },
    );
    await command("closecontentsheet");
    await until(
      state,
      (value) => value.responses.includes("contentsheet:closed"),
      "content sheet closed",
    );
    await call("macos_activate_app", { app: fixtureId }, settingsLike);
    const observe = async () =>
      (
        await call(
          "macos_observe",
          { app: fixtureId, limit: 2000 },
          settingsLike,
        )
      ).data as unknown as Observation;
    // No menu command matches ⌘⇧G, so it goes to the chooser with the fixture in front.
    const goTo = await call(
      "macos_press_key",
      {
        observationId: (await observe()).observationId,
        key: "cmd+shift+g",
        delivery: "foreground",
      },
      settingsLike,
    );
    check("Settings-like chooser: ⌘⇧G is sent", goTo.ok, goTo.error);
    const nested = await until(
      () => blockers(fixtureId, settingsLike),
      (value) => sheets(value).length >= 2,
      "Go to Folder sheet listed",
      5000,
    );
    // The sheet's shape, which the allow-list matches (native/Blockers.swift, blockerGoToFolder):
    // the AX sheet with the Go to Folder blocker's frame, its rows to depth 4.
    const observed = await observe();
    const tree = observed.elements;
    const goToBlocker = sheets(nested).find(
      (item) => item.message === "Go to Folder",
    );
    const goToSheet = tree.find(
      (item) =>
        item.role === "AXSheet" &&
        item.bounds !== undefined &&
        goToBlocker?.bounds !== undefined &&
        Math.abs(item.bounds.width - goToBlocker.bounds.width) < 2 &&
        Math.abs(item.bounds.height - goToBlocker.bounds.height) < 2,
    );
    const depthIn = (row: (typeof tree)[number]) => {
      let depth = 0;
      for (
        let parent = row.parent;
        parent;
        parent = tree.find((item) => item.elementId === parent)?.parent
      ) {
        depth++;
        if (parent === goToSheet?.elementId) return depth;
      }
      return 0;
    };
    const shapeRows = tree.filter((row) => {
      const depth = depthIn(row);
      return depth > 0 && depth <= 4;
    });
    check(
      "Settings-like chooser: its Go to Folder sheet is part of the chooser",
      sheets(nested).every(
        (item) => item.filePanel === true && item.protected === false,
      ),
      {
        sheets: sheets(nested),
        observed: {
          rows: tree.length,
          truncated: (observed as { truncated?: boolean }).truncated,
          sheets: tree
            .filter((item) => item.role === "AXSheet")
            .map((item) => ({
              id: item.elementId,
              title: item.title,
              bounds: item.bounds,
            })),
        },
        shape: shapeRows
          .map(
            (row) =>
              `${"  ".repeat(depthIn(row) - 1)}${row.role}${row.title ? ` "${row.title}"` : ""}${row.description ? ` (${row.description})` : ""}`,
          )
          .slice(0, 60),
      },
    );
    const typed = await call(
      "macos_type_text",
      { observationId: (await observe()).observationId, text: "/tmp" },
      settingsLike,
    );
    check(
      "Settings-like chooser: typing into the Go to Folder sheet is not refused",
      typed.ok,
      typed.error,
    );
    for (let i = 0; i < 2; i++)
      await call(
        "macos_press_key",
        {
          observationId: (await observe()).observationId,
          key: "escape",
          delivery: "foreground",
        },
        settingsLike,
      );
    await until(
      state,
      (value) => value.responses.includes("opensheet:cancel"),
      "open sheet cancelled",
      5000,
    );
    // Any other sheet of a Settings app stays a permission decision.
    await command("sheet");
    await until(state, (value) => value.presenting?.includes("sheet"), "sheet");
    await until(
      () => blockers(fixtureId, settingsLike),
      (value) => sheets(value).length === 1,
      "document sheet listed",
    );
    const sheetObservation = await observe();
    const refused = await call(
      "macos_click",
      {
        observationId: sheetObservation.observationId,
        elementId: button(sheetObservation, "Close Sheet").elementId,
      },
      settingsLike,
    );
    check(
      "Settings-like chooser: an ordinary Settings sheet is still protected",
      refused.error?.code === "security_dialog_protected",
      refused.error,
    );
    const closed = await clickElement("Close Sheet");
    check(
      "Settings-like chooser: the ordinary sheet closes for a plain client",
      closed.ok,
      closed.result.error,
    );
  });

  await scenario("save sheet", async () => {
    const { blocker } = await present("savesheet", "app_sheet");
    // The blocker names the sheet's window; the sheet is no Accessibility window of the app, and
    // capturing it by that ID was refused as wrong_window (smoke-1 on 6f91869, Automator 258922d0).
    const sheetShot = await call("macos_screenshot", {
      app: fixtureId,
      windowId: blocker.windowId,
      image: { maxLongEdge: 400 },
    });
    check(
      "save sheet: its window is captured by the ID the blocker names",
      sheetShot.ok && sheetShot.images === 1,
      sheetShot.error,
    );
    check(
      "save sheet: panel sheet",
      blocker.style === "panel" &&
        ["Cancel", "Save"].every((item) => blocker.buttons.includes(item)),
      blocker,
    );
    // A file chooser is ordinary UI, also as a System Settings sheet (section 11ab).
    check(
      "save sheet: reported as a file panel",
      (blocker as { filePanel?: boolean }).filePanel === true,
      blocker,
    );
    check(
      "save sheet: text field values are not read",
      !JSON.stringify(blocker).includes("fixture-untitled"),
      blocker.message,
    );
    const cancel = await clickElement("Cancel");
    check("save sheet: Cancel works", cancel.ok, cancel.result.error);
    await until(
      state,
      (value) => value.responses.includes("savesheet:cancel"),
      "save sheet cancelled",
    );
  });

  await scenario("AX-modal stand-in window", async () => {
    // Background-safe: a window ordered front without activation whose AX shape is modal.
    const { blocker } = await present("modalflag", "app_modal_window");
    check(
      "AX-modal window: classified app-scope with title, message and button",
      blocker.scope === "app" &&
        blocker.blocksTarget &&
        blocker.agentMayDismiss &&
        blocker.title === "Fixture Flagged Modal" &&
        blocker.message.includes("Fixture flagged modal text") &&
        blocker.buttons.includes("Flagged Done"),
      blocker,
    );
    const observed = await observe(true);
    const listed = own(observed.blockers ?? []).find(
      (item) => item.kind === "app_modal_window",
    );
    check(
      "AX-modal window: observe includeBlockers maps button element IDs",
      (listed?.buttonElementIds ?? []).length >= 1,
      listed,
    );
    check(
      "AX-modal window: its close button is reported with an element ID",
      blocker.closeButton === true &&
        typeof listed?.closeButtonElementId === "string",
      listed,
    );
    const clicks = await state();
    const blocked = await clickElement("Second Action", "blocked_by_modal");
    check(
      "AX-modal window: element click on another window refused with blocked_by_modal",
      blocked.ok &&
        (blocked.result.error?.details?.blockers as Blocker[])?.[0]?.kind ===
          "app_modal_window" &&
        (blocked.result.error?.message ?? "").includes("Fixture Flagged Modal"),
      blocked.result.error,
    );
    check(
      "AX-modal window: no button cancels it, so the refusal names Escape and the close button",
      (blocked.result.error?.message ?? "").includes(
        'macos_press_key "escape"',
      ) &&
        (blocked.result.error?.message ?? "").includes("closeButtonElementId"),
      blocked.result.error?.message,
    );
    const main = observed.windows.find(
      (item) => item.windowId === clicks.mainWindowNumber,
    );
    const b = blocker.bounds;
    const point =
      main && b
        ? [
            [main.bounds.X + 30, main.bounds.Y + main.bounds.Height - 30],
            [
              main.bounds.X + main.bounds.Width - 30,
              main.bounds.Y + main.bounds.Height - 30,
            ],
            [main.bounds.X + 30, main.bounds.Y + 60],
          ].find(
            ([x, y]) =>
              !(
                (x as number) >= b.x &&
                (x as number) <= b.x + b.width &&
                (y as number) >= b.y &&
                (y as number) <= b.y + b.height
              ),
          )
        : undefined;
    if (point) {
      const refused = await clickPoint(point[0] as number, point[1] as number);
      check(
        "AX-modal window: coordinate click on the blocked main window refused",
        refused.error?.code === "blocked_by_modal",
        refused.error,
      );
    } else
      check(
        "AX-modal window: coordinate click on the blocked main window refused",
        false,
        "no uncovered point",
      );
    await sleep(400);
    const unchanged = await state();
    check(
      "AX-modal window: blocked windows received nothing",
      unchanged.mainClicks === clicks.mainClicks &&
        unchanged.secondClicks === clicks.secondClicks,
      unchanged,
    );
    const done = await clickElement("Flagged Done");
    check("AX-modal window: its own button works", done.ok, done.result.error);
    await until(
      state,
      (value) => value.responses.includes("modalflag:done"),
      "flagged modal done",
    );
  });

  await foregroundOnly("custom modal window (NSApp.runModal)", async () => {
    const { blocker } = await present("modalwindow", "app_modal_window");
    check(
      "modal window: title, message and button",
      blocker.title === "Fixture Modal Window" &&
        blocker.message.includes("Fixture custom modal window") &&
        blocker.buttons.includes("Modal Done") &&
        blocker.scope === "app",
      blocker,
    );
    const blocked = await clickElement("Second Action", "blocked_by_modal");
    check(
      "modal window: other windows refused",
      blocked.ok,
      blocked.result.error,
    );
    const done = await clickElement("Modal Done");
    check("modal window: its own button works", done.ok, done.result.error);
    await until(
      state,
      (value) => value.responses.includes("modalwindow:done"),
      "modal window done",
    );
  });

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
  guardRun = await launchInBackground(
    guardApp,
    [guardPath, dir, "guard"],
    async () => (await guardState()).pid,
  );
  guardPid = guardRun.pid;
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
  check(
    "protected stand-in: title and buttons read",
    entry.title === "Guard Dialog" &&
      ["Allow", "Deny"].every((item) => entry.buttons.includes(item)),
    entry,
  );
  const before = { fixture: await state(), guard: await guardState() };
  const covered = await clickPoint(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2,
  );
  check(
    "protected stand-in: coordinate click over it refused with security_dialog_protected",
    covered.error?.code === "security_dialog_protected" &&
      (covered.error?.details?.owner as { bundleId?: string })?.bundleId ===
        guardId,
    covered.error,
  );
  const fresh = await observe();
  const action = button(fresh, "Main Action");
  if (!action.bounds) throw new Error("Main Action has no bounds");
  const uncovered = await call("macos_click", {
    observationId: fresh.observationId,
    x: action.bounds.x + action.bounds.width / 2,
    y: action.bounds.y + action.bounds.height / 2,
  });
  check(
    "protected stand-in: uncovered coordinate click still dispatched",
    uncovered.ok,
    uncovered.error,
  );
  await until(
    state,
    (value) => value.mainClicks === before.fixture.mainClicks + 1,
    "uncovered click delivered",
  );
  await sleep(300);
  const guardAfter = await guardState();
  check(
    "protected stand-in: guard received no input",
    guardAfter.allowClicks === before.guard.allowClicks &&
      guardAfter.denyClicks === before.guard.denyClicks,
    guardAfter,
  );
  const direct = await call("macos_observe", { app: guardId });
  check(
    "protected stand-in: observing it as a target refused",
    direct.error?.code === "security_dialog_protected",
    direct.error,
  );
  if (foreground) {
    const directActivate = await call("macos_activate_app", {
      app: guardId,
    });
    check(
      "protected stand-in: activating it refused",
      directActivate.error?.code === "security_dialog_protected",
      directActivate.error,
    );
  } else
    skipped.push({
      name: "protected stand-in: activating it refused",
      reason: "sends an activation request; foreground-only",
    });
  // The protected window worded like macOS's Automation prompt for the Scripts helper
  // (docs/features/tool-loop.md, section 9): the specific code naming the app, the blocker entry,
  // and the menu-bar panel's line (read through macos_feedback, never by opening the menu).
  await writeFile(`${guardPath}.cmd`, "automationtext");
  const prompted = await until(
    () => blockers(fixtureId),
    (value) =>
      value.blockers.some(
        (item) =>
          item.ownerBundleId === guardId &&
          (item as { automationPrompt?: { target?: string } }).automationPrompt
            ?.target === "Blockers Fixture",
      ),
    "automation prompt detected",
  );
  check(
    "automation prompt: the blocker names the helper and the app",
    prompted.blockers.some((item) => item.ownerBundleId === guardId),
    prompted.blockers.find((item) => item.ownerBundleId === guardId),
  );
  const promptClick = await clickPoint(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2,
  );
  const promptDetails = promptClick.error?.details?.automationPrompt as
    | { target?: string; helper?: string }
    | undefined;
  check(
    "automation prompt: a click over it is refused with automation_prompt_pending",
    promptClick.error?.code === "automation_prompt_pending" &&
      promptDetails?.target === "Blockers Fixture" &&
      promptDetails?.helper === "macOS Computer Use Scripts" &&
      String(promptClick.error?.message).includes("Blockers Fixture"),
    promptClick.error,
  );
  const promptObserve = await call("macos_observe", { app: guardId });
  check(
    "automation prompt: observing it is refused with automation_prompt_pending",
    promptObserve.error?.code === "automation_prompt_pending",
    promptObserve.error,
  );
  const panel = await until(
    async () =>
      ((await call("macos_feedback", {})).data ?? {}) as {
        automationPrompts?: { target?: string }[];
      },
    (value) =>
      value.automationPrompts?.some(
        (item) => item.target === "Blockers Fixture",
      ) === true,
    "menu-bar panel lists the prompt",
  );
  check(
    "automation prompt: the menu-bar panel asks the user to answer it",
    true,
    panel.automationPrompts,
  );
  await writeFile(`${guardPath}.cmd`, "plaintext");
  const guardAfterPrompt = await guardState();
  check(
    "automation prompt: the guard received no input",
    guardAfterPrompt.allowClicks === before.guard.allowClicks &&
      guardAfterPrompt.denyClicks === before.guard.denyClicks,
    guardAfterPrompt,
  );
  const ordinary = await blockers(fixtureId, plain);
  const other = ordinary.blockers.find(
    (item) => item.ownerBundleId === guardId,
  );
  check(
    "unconfigured worker: the same window is other_process_modal (visual only)",
    other?.kind === "other_process_modal" &&
      !other.protected &&
      !other.blocksTarget &&
      other.reason === "occludes_target_window",
    other,
  );
  outcome = checks.every((item) => item.pass) ? "passed" : "failed";
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
} finally {
  await command("dismiss").catch(() => {});
  const finalFixture = await state().catch(() => undefined);
  const finalGuard = await guardState().catch(() => undefined);
  if (fixturePid)
    check(
      "no activation: the fixture never became active",
      foreground || finalFixture?.activations === 0,
      { activations: finalFixture?.activations },
    );
  if (guardPid)
    check(
      "no activation: the guard never became active",
      foreground || finalGuard?.activations === 0,
      { activations: finalGuard?.activations },
    );
  for (const app of [fixture, guardRun]) {
    app?.kill();
    if (app) await Promise.race([app.exited, sleep(3000)]);
  }
  // Never activate anything to "restore" focus: no test app may have taken it.
  focusKept("blockers E2E");
  if (frontBefore)
    check("no activation: no test app took the foreground", !focusTaken, {
      before: frontBefore,
      after: frontmostApp(),
      userSwitches,
    });
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await plain.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  await settingsLike
    .callTool({ name: "turn_ended", arguments: {} })
    .catch(() => {});
  await client.close();
  await plain.close();
  await settingsLike.close();
  const passed = checks.filter((item) => item.pass).length;
  const failed = checks.length - passed;
  if (failed || failure) outcome = "failed";
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        passed,
        failed,
        observedAt: new Date().toISOString(),
        environment: {
          macOS: execFileSync("sw_vers", ["-productVersion"], {
            encoding: "utf8",
          }).trim(),
          arch: process.arch,
        },
        foreground,
        frontmost: { before: frontBefore, userSwitches },
        skipped,
        checks,
        opportunistic,
        steps,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome,
      passed,
      failed,
      skipped: skipped.length,
      artifact: dir,
    }),
  );
  process.exitCode = outcome === "passed" ? 0 : 1;
}
