// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/activity.ts
// Activity timeline, per-session cursors, presence notices and keep-awake (docs/features/activity.md).
// Two MCP clients (two sessions) drive dist/server.js against one staged test worker on a private
// daemon socket with its own activity directory, then a stdio worker simulates Reduce Motion.
// Everything runs in the background: no app is activated and no menu is opened. Writes
// artifacts/activity-<timestamp>/result.json.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/activity-${stamp}`);
await mkdir(dir, { recursive: true });
if (!existsSync(resolve(root, "dist/server.js")))
  throw new Error("Run bun run build first");

// ---------- fixture, AX helper, worker ----------
const fixtureId = "dev.novnski.macos-computer-use.fixture.activity";
const fixtureBinary = resolve(root, "build/activity-fixture");
const timelineAX = resolve(root, "build/timeline-ax");
for (const [source, output] of [
  ["e2e/ActivityFixture.swift", fixtureBinary],
  ["e2e/TimelineAX.swift", timelineAX],
])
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
const fixtureApp = resolve(root, "build/Activity Fixture.app");
await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
await writeFile(
  resolve(fixtureApp, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${fixtureId}</string><key>CFBundleName</key><string>Activity Fixture</string><key>CFBundleExecutable</key><string>activity-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
await copyFile(
  fixtureBinary,
  resolve(fixtureApp, "Contents/MacOS/activity-fixture"),
);
// The build's identity, never ad-hoc (e2e/sign.ts).
signForTests(fixtureApp);
signForTests(timelineAX);
const workerApp = await stageTestWorker(root);
const store = resolve(dir, "store");
const reduceMotionStore = resolve(dir, "store-reduce-motion");
const socket = socketPath();

// ---------- results ----------
const checks: { check: string; passed: boolean; detail?: unknown }[] = [];
const blocked: { check: string; reason: string }[] = [];
const evidence: Record<string, unknown> = {};
const canary = `zebra-canary-${randomBytes(6).toString("hex")}`;
const missingCanary = `quokka-canary-${randomBytes(6).toString("hex")}`;
const redact = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value ?? null)
      .replaceAll(canary, "<canary>")
      .replaceAll(missingCanary, "<canary-2>"),
  );
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail: redact(detail) }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
  return passed;
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(
  read: () => Promise<T> | T,
  ok: (value: T) => boolean,
  timeoutMs = 6000,
): Promise<{ value: T; ok: boolean }> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return { value, ok: true };
    if (Date.now() > end) return { value, ok: false };
    await sleep(150);
  }
}

// ---------- seed the store: expired entries, a torn line and an orphan thumbnail ----------
await mkdir(resolve(store, "thumbnails"), { recursive: true, mode: 0o700 });
const day = 86400000;
const seed = [
  ...Array.from({ length: 5 }, (_, index) => ({
    id: `expired-${index}`,
    t: Date.now() - 40 * day + index,
    time: new Date(Date.now() - 40 * day).toISOString(),
    session: "seed-session",
    client: "Seed",
    app: "Seed App",
    method: "act",
    operation: "click",
    outcome: "ok",
    summary: `Expired seed ${index}`,
  })),
  ...Array.from({ length: 3 }, (_, index) => ({
    id: `recent-${index}`,
    t: Date.now() - day + index,
    time: new Date(Date.now() - day).toISOString(),
    session: "seed-session",
    client: "Seed",
    app: "Seed App",
    method: "act",
    operation: "click",
    outcome: "ok",
    summary: `Recent seed ${index}`,
  })),
];
await writeFile(
  resolve(store, "timeline.jsonl"),
  `${seed.map((entry) => JSON.stringify(entry)).join("\n")}\n{"torn": tru\n`,
  { mode: 0o600 },
);
await writeFile(resolve(store, "thumbnails/orphan.jpg"), "not a thumbnail", {
  mode: 0o600,
});
/** The user's settings file: notices are opt-in, and this suite opts in to test them. */
async function settings(value: Record<string, unknown>) {
  await writeFile(
    resolve(store, "settings.json"),
    JSON.stringify({
      notices: { enabled: true, position: "top-center" },
      ...value,
    }),
    { mode: 0o600 },
  );
  // The worker rereads a changed file (inode, size, modification time) at most once a second.
  await sleep(1100);
}
await settings({});
async function storeEntries(): Promise<Record<string, unknown>[]> {
  const text = await readFile(resolve(store, "timeline.jsonl"), "utf8").catch(
    () => "",
  );
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}
async function filesUnder(path: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true }).catch(
    () => [],
  )) {
    const full = resolve(path, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}
/** Every byte of every file in the directory, searched for the secret strings. */
async function secretsOnDisk(path: string) {
  const hits: string[] = [];
  for (const file of await filesUnder(path)) {
    const bytes = await readFile(file);
    for (const secret of [canary, missingCanary])
      if (bytes.includes(Buffer.from(secret)))
        hits.push(`${file}: ${secret === canary ? "canary" : "canary-2"}`);
  }
  return hits;
}
const mode = async (path: string) =>
  ((await stat(path).catch(() => null))?.mode ?? 0) & 0o777;

// ---------- process helpers ----------
type Row = {
  id: number;
  pid: number;
  layer: number;
  alpha: number;
  bounds: Record<string, number>;
};
const windowList = (): Row[] =>
  JSON.parse(
    execFileSync(fixtureBinary, ["--window-list"], { encoding: "utf8" }),
  );
type Assertion = { pid: number; type: string; name: string };
function assertions(): Assertion[] {
  const text = execFileSync("pmset", ["-g", "assertions"], {
    encoding: "utf8",
  });
  const out: Assertion[] = [];
  for (const match of text.matchAll(
    /pid (\d+)\([^)]*\): \[[^\]]+\] [\d:]+ (\w+) named: "([^"]*)"/g,
  ))
    out.push({ pid: Number(match[1]), type: match[2], name: match[3] });
  return out;
}
const statePath = resolve(dir, "fixture.json");
type FixtureState = {
  pid: number;
  windows: number[];
  cover: number;
  presses: number[];
  values: string[];
  active: boolean;
};
const fixtureState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8").catch(() => "{}"));
let command = 0;
const fixtureCommand = (text: string) =>
  writeFile(`${statePath}.cmd.${String(++command).padStart(4, "0")}`, text);
function timelineAx(...args: string[]) {
  const run = spawnSync(timelineAX, args, { encoding: "utf8" });
  try {
    return JSON.parse(run.stdout) as Record<string, unknown>;
  } catch {
    return { error: run.stderr || run.stdout };
  }
}
/** One request on its own daemon connection (its own worker session). */
function workerRequest(
  method: string,
  args: Record<string, unknown> = {},
): Promise<{
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string };
}> {
  return new Promise((done, reject) => {
    const connection = createConnection(socket);
    let buffer = "";
    const timer = setTimeout(() => {
      connection.destroy();
      reject(new Error(`${method} timed out`));
    }, 20000);
    connection.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    connection.on("connect", () =>
      connection.write(`${JSON.stringify({ ...args, id: 1, method })}\n`),
    );
    connection.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      connection.destroy();
      done(JSON.parse(buffer.slice(0, end)));
    });
  });
}

// ---------- MCP sessions ----------
type Result = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
  text: string;
};
const baseEnv = {
  ...(process.env as Record<string, string>),
  MACOS_COMPUTER_USE_APP_PATH: workerApp,
};
async function connect(name: string, env: Record<string, string>) {
  const client = new Client({ name, version: "1.0" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env: { ...baseEnv, ...env },
    }),
  );
  return client;
}
const steps: unknown[] = [];
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const result = await client.callTool({ name, arguments: args });
  const structured = (result.structuredContent ?? {}) as Partial<Result>;
  const text = result.content
    .filter((item) => item.type === "text")
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("\n");
  const output = {
    ok: structured.ok ?? !result.isError,
    data: structured.data,
    error: structured.error,
    text,
  };
  steps.push(
    redact({
      name,
      args,
      ok: output.ok,
      error: output.error,
      text: name === "js" ? text.slice(0, 2000) : undefined,
    }),
  );
  return output;
}
type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
async function observe(client: Client) {
  const result = await call(client, "macos_observe", { app: fixtureId });
  if (!result.ok) throw new Error(`observe failed: ${result.error?.code}`);
  return result.data as {
    observationId: string;
    elements: Element[];
    windows: { windowId: number }[];
  };
}
const byTitle = (elements: Element[], title: string) => {
  const found = elements.find((item) => item.title === title);
  if (!found) throw new Error(`no element titled ${title}`);
  return found.elementId;
};
/** The text field in the same window as "Press <name>" (observations list windows front to back). */
const field = (elements: Element[], name: "A" | "B") => {
  const button = elements.find((item) => item.title === `Press ${name}`);
  const center = (item?: Element) => [
    (item?.bounds?.x ?? 0) + (item?.bounds?.width ?? 0) / 2,
    (item?.bounds?.y ?? 0) + (item?.bounds?.height ?? 0) / 2,
  ];
  const [bx, by] = center(button);
  const fields = elements
    .filter((item) => item.role === "AXTextField" && item.bounds)
    .sort((a, b) => {
      const [ax, ay] = center(a);
      const [cx, cy] = center(b);
      return Math.hypot(ax - bx, ay - by) - Math.hypot(cx - bx, cy - by);
    });
  if (!button || fields.length < 2) throw new Error("fixture fields not found");
  return fields[0].elementId;
};
async function press(client: Client, title: string, summary: string) {
  // A window the fixture just ordered in can reach the accessibility tree a moment later.
  const { value: state, ok } = await until(
    () => observe(client),
    (value) => value.elements.some((item) => item.title === title),
    3000,
  );
  if (!ok)
    throw new Error(
      `no element titled ${title}: ${JSON.stringify({ windows: state.windows, titles: state.elements.map((item) => item.title).filter(Boolean) })}`,
    );
  return call(client, "macos_click", {
    observationId: state.observationId,
    elementId: byTitle(state.elements, title),
    summary,
  });
}
type Cursor = {
  session: string;
  label: string;
  color: string;
  windowId: number;
  targetWindowId?: number;
  visible: boolean;
  alpha: number;
  covered: boolean;
  motion: string;
  lastMove: string;
};
type Notice = {
  kind: string;
  session: string;
  client: string;
  text: string;
  windowId: number;
  visible: boolean;
  nonActivating: boolean;
  ignoresMouse: boolean;
};
type Feedback = {
  cursorVisible: boolean;
  cursorWindowId: number | null;
  cursors: Cursor[];
  reduceMotion: { enabled: boolean; source: string };
  presence: { stopHint: string; visible: Notice[]; recent: Notice[] };
  keepAwake: {
    systemSleepPrevented: boolean;
    displaySleepPrevented: boolean;
    idleReleased: boolean;
    assertionName: string;
  };
  activity: {
    entries: number;
    directory: string;
    testDirectory: boolean;
    storageError?: string;
  };
};
const feedback = async (client: Client) =>
  (await call(client, "macos_feedback")).data as unknown as Feedback;
async function activity(client: Client, limit = 200) {
  const result = await call(client, "macos_activity", { limit });
  return result.data as {
    session: string;
    client: string;
    entries: Record<string, unknown>[];
  };
}

const focusAtStart = frontmostApp();
let outcome = "failed";
let failure: string | undefined;
let fixture: Awaited<ReturnType<typeof launchInBackground>> | undefined;
const clients: Client[] = [];
let workerPid = 0;
try {
  fixture = await launchInBackground(
    fixtureApp,
    [statePath],
    async () => (await fixtureState()).pid,
  );
  const ready = await until(fixtureState, (s) => s.windows?.length === 2);
  if (!ready.ok) throw new Error("fixture windows did not open");
  const [windowA, windowB] = ready.value.windows;
  const daemonEnv = {
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_ACTIVITY_DIR: store,
    MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S: "6",
  };
  const agentA = await connect("Activity Agent A", daemonEnv);
  clients.push(agentA);
  const agentB = await connect("Activity Agent B", daemonEnv);
  clients.push(agentB);

  // ---------- schemas ----------
  const tools = (await agentA.listTools()).tools;
  const activityTool = tools.find((tool) => tool.name === "macos_activity");
  check(
    "macos_activity is listed read-only",
    activityTool?.annotations?.readOnlyHint === true,
    activityTool?.annotations,
  );
  const withSummary = tools
    .filter(
      (tool) =>
        (tool.inputSchema as { properties?: Record<string, unknown> })
          .properties?.summary !== undefined,
    )
    .map((tool) => tool.name)
    .sort();
  const mutating = tools
    .filter(
      (tool) =>
        tool.annotations?.readOnlyHint === false &&
        !["js", "js_reset", "turn_ended"].includes(tool.name),
    )
    .map((tool) => tool.name)
    .sort();
  check(
    "every mutating native tool takes summary",
    mutating.every((name) => withSummary.includes(name)),
    { mutating, withSummary },
  );

  const permissions = (await call(agentA, "macos_permissions")).data ?? {};
  workerPid = Number(permissions.pid);
  evidence.worker = {
    pid: workerPid,
    bundlePath: permissions.bundlePath,
    accessibility: permissions.accessibility,
    screenRecording: permissions.screenRecording,
  };
  if (permissions.accessibility !== true)
    throw new Error("blocked: the test worker has no Accessibility permission");

  // ---------- two sessions, two cursors ----------
  const clickA = await press(
    agentA,
    "Press A",
    "Presses A for the activity test",
  );
  const clickB = await press(
    agentB,
    "Press B",
    "Presses B for the activity test",
  );
  check("both sessions clicked", clickA.ok && clickB.ok, {
    a: clickA.error,
    b: clickB.error,
  });
  const presses = await until(
    fixtureState,
    (s) => s.presses?.[0] === 1 && s.presses?.[1] === 1,
  );
  check("fixture saw one press in each window", presses.ok, presses.value);
  const sessionA = (await activity(agentA)).session;
  const sessionB = (await activity(agentB)).session;
  const both = await feedback(agentA);
  const cursorA = both.cursors.find((cursor) => cursor.session === sessionA);
  const cursorB = both.cursors.find((cursor) => cursor.session === sessionB);
  evidence.cursors = both.cursors;
  check(
    "one cursor per session, both visible",
    !!cursorA?.visible && !!cursorB?.visible && both.cursors.length === 2,
    both.cursors,
  );
  check(
    "each cursor above its own target window",
    cursorA?.targetWindowId === windowA && cursorB?.targetWindowId === windowB,
    {
      windowA,
      windowB,
      a: cursorA?.targetWindowId,
      b: cursorB?.targetWindowId,
    },
  );
  check(
    "distinct colors and client labels",
    cursorA?.color !== cursorB?.color &&
      cursorA?.label === "Activity Agent A" &&
      cursorB?.label === "Activity Agent B",
    {
      a: [cursorA?.color, cursorA?.label],
      b: [cursorB?.color, cursorB?.label],
    },
  );
  check(
    "macos_feedback cursorVisible/cursorWindowId describe the caller's cursor",
    both.cursorVisible === true && both.cursorWindowId === cursorA?.windowId,
    { cursorWindowId: both.cursorWindowId, a: cursorA?.windowId },
  );
  const list = windowList();
  evidence.windowList = list;
  const index = (id?: number) => list.findIndex((row) => row.id === id);
  check(
    "window list: two worker cursor panels on screen, each in front of its target",
    [cursorA, cursorB].every(
      (cursor) =>
        index(cursor?.windowId) >= 0 &&
        list[index(cursor?.windowId)].pid === workerPid &&
        index(cursor?.windowId) < index(cursor?.targetWindowId),
    ),
    {
      a: [index(cursorA?.windowId), index(windowA)],
      b: [index(cursorB?.windowId), index(windowB)],
    },
  );
  const systemReduceMotion = both.reduceMotion.enabled;
  evidence.systemReduceMotion = both.reduceMotion;
  check(
    "between actions the cursor shows the thinking state",
    cursorA?.motion === (systemReduceMotion ? "thinking_static" : "thinking"),
    cursorA?.motion,
  );

  // ---------- presence ----------
  const starts = both.presence.visible.filter(
    (notice) => notice.kind === "start",
  );
  evidence.presenceStart = both.presence;
  const noticeA = starts.find((notice) => notice.session === sessionA);
  const noticeB = starts.find((notice) => notice.session === sessionB);
  check(
    "a start notice per session names client, app and how to stop",
    noticeA?.text ===
      `Activity Agent A is using Activity Fixture · ${both.presence.stopHint}` &&
      noticeB?.text ===
        `Activity Agent B is using Activity Fixture · ${both.presence.stopHint}`,
    starts.map((notice) => notice.text),
  );
  check(
    "notices are non-activating, click-through worker panels on screen",
    [noticeA, noticeB].every(
      (notice) =>
        notice?.nonActivating === true &&
        notice.ignoresMouse === true &&
        list.some((row) => row.id === notice.windowId && row.pid === workerPid),
    ),
  );
  check(
    "stop hint uses the menu wording until a global shortcut exists",
    both.presence.stopHint === "Stop all computer use in the menu bar" ||
      /to stop$/.test(both.presence.stopHint),
    both.presence.stopHint,
  );
  await press(agentA, "Press A", "Presses A again in the same task");
  const glided = (await feedback(agentA)).cursors.find(
    (cursor) => cursor.session === sessionA,
  );
  check(
    "a shown cursor glides to the next target after the action (jumps under Reduce Motion)",
    glided?.lastMove === (systemReduceMotion ? "jump" : "glide"),
    glided?.lastMove,
  );
  const repeat = await feedback(agentA);
  const startsForA = [...repeat.presence.visible, ...repeat.presence.recent]
    .filter((notice) => notice.kind === "start" && notice.session === sessionA)
    .map((notice) => notice.text);
  check(
    "no second notice for the same app in the same task",
    startsForA.length === 1,
    startsForA,
  );
  const gone = await until(
    () => feedback(agentA),
    (value) =>
      value.presence.visible.every((notice) => notice.kind !== "start"),
    7000,
  );
  // The panels fade out for 0.25 s after the notice ends.
  const closed = await until(
    () => windowList(),
    (rows) =>
      [noticeA, noticeB].every(
        (notice) => !rows.some((row) => row.id === notice?.windowId),
      ),
    2000,
  );
  check(
    "start notices close on their own and leave the window list",
    gone.ok && closed.ok,
    {
      visible: gone.value.presence.visible,
      notices: [noticeA?.windowId, noticeB?.windowId],
    },
  );

  // ---------- covered target ----------
  await fixtureCommand("front");
  await sleep(300);
  await press(agentA, "Press A", "Presses A before covering");
  const beforeCover = (await feedback(agentA)).cursors.find(
    (cursor) => cursor.session === sessionA,
  );
  if (beforeCover?.covered)
    blocked.push({
      check: "cursor fades when its target window is covered",
      reason: "another app's window already covers the fixture window",
    });
  else {
    await fixtureCommand("cover");
    const covered = await until(
      () => feedback(agentA),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.session === sessionA && cursor.covered && cursor.alpha === 0,
        ),
      4000,
    );
    await fixtureCommand("uncover");
    const uncovered = await until(
      () => feedback(agentA),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.session === sessionA &&
            !cursor.covered &&
            cursor.alpha === 1,
        ),
      4000,
    );
    check(
      "cursor fades when its target window is covered and returns after",
      covered.ok && uncovered.ok,
      {
        covered: covered.value.cursors,
        uncovered: uncovered.value.cursors,
      },
    );
  }
  // Back behind the user's windows: the fixture was in front only for the coverage check.
  await fixtureCommand("back");

  // ---------- timeline content, secrets and file modes ----------
  let state = await observe(agentA);
  const fieldA = field(state.elements, "A");
  const setValue = await call(agentA, "macos_set_value", {
    observationId: state.observationId,
    elementId: fieldA,
    text: canary,
    summary: "Fills field A with a test value",
  });
  const valueAfterSet = (
    await until(fixtureState, (value) => value.values?.[0] === canary, 2000)
  ).value.values?.[0];
  state = await observe(agentA);
  const typed = await call(agentA, "macos_type_text", {
    observationId: state.observationId,
    text: canary,
    summary: "Types a test value",
  });
  state = await observe(agentA);
  const key = await call(agentA, "macos_press_key", {
    observationId: state.observationId,
    key: "x",
    summary: "Presses one key",
  });
  // Field B is untouched, so the selection fails on the missing text and consumes the observation.
  await sleep(300);
  state = await observe(agentA);
  const select = await call(agentA, "macos_select_text", {
    observationId: state.observationId,
    elementId: field(state.elements, "B"),
    text: missingCanary,
    summary: "Selects text that is not there",
  });
  const stale = await call(agentA, "macos_click", {
    observationId: state.observationId,
    elementId: byTitle(state.elements, "Press A"),
    summary: "Clicks with a consumed observation",
  });
  const js = await call(agentA, "js", {
    code: `var app = await cua.getApp(${JSON.stringify(fixtureId)}); await app.setValue(${Number(fieldA)}, ${JSON.stringify(`${canary}-js`)}, {summary: "Sets field A through cua"}); var mine = await cua.getActivity({emit:false}); nodeRepl.write(JSON.stringify({sessions: [...new Set(mine.map(e => e.session))], summaries: mine.map(e => e.summary)}));`,
  });
  evidence.actions = redact({
    setValue: setValue.error ?? "ok",
    typed: typed.error ?? "ok",
    key: key.error ?? "ok",
    select: select.error ?? "ok",
    stale: stale.error ?? "ok",
  });
  check(
    "set_value with the canary dispatched",
    setValue.ok && valueAfterSet === canary,
  );
  check(
    "select_text of an absent string and a consumed observation fail",
    select.error?.code === "text_not_found" &&
      stale.error?.code === "stale_observation",
    { select: select.error?.code, stale: stale.error?.code },
  );
  // Timeline writes are batched off the action path: wait for the last action's line.
  const entries = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Sets field A through cua"),
    )
  ).value;
  evidence.storeEntries = redact(entries);
  const mine = entries.filter((entry) => entry.session === sessionA);
  const summaryOf = (text: string) =>
    mine.find((entry) => entry.summary === text);
  const setEntry = summaryOf("Fills field A with a test value");
  check(
    "timeline entry: time, session, client, app, operation, summary, outcome",
    typeof setEntry?.time === "string" &&
      setEntry.client === "Activity Agent A" &&
      setEntry.app === "Activity Fixture" &&
      setEntry.bundleId === fixtureId &&
      setEntry.operation === "set_value" &&
      setEntry.outcome === "ok",
    setEntry,
  );
  check(
    "failures record their error code only",
    summaryOf("Clicks with a consumed observation")?.error ===
      "stale_observation" &&
      summaryOf("Selects text that is not there")?.outcome === "error" &&
      entries.every((entry) => entry.message === undefined),
    {
      stale: summaryOf("Clicks with a consumed observation"),
      select: summaryOf("Selects text that is not there"),
    },
  );
  check(
    "typed text, key names and values are never fields of an entry",
    entries.every(
      (entry) =>
        !["text", "key", "value", "path", "keys"].some((name) => name in entry),
    ) &&
      summaryOf("Presses one key")?.operation === "press_key" &&
      summaryOf("Types a test value")?.operation === "type_text",
  );
  check(
    "cua actions carry their summary into the same session",
    summaryOf("Sets field A through cua")?.operation === "set_value" &&
      js.text.includes(`"sessions":["${sessionA}"]`),
    js.text.slice(-400),
  );
  const leaks = await secretsOnDisk(store);
  check(
    "the typed canary never appears in any file of the activity store",
    leaks.length === 0,
    leaks,
  );
  check(
    "expired seed entries and the torn line were pruned",
    !entries.some((entry) => String(entry.id).startsWith("expired-")) &&
      entries.some((entry) => entry.id === "recent-0") &&
      !(await readFile(resolve(store, "timeline.jsonl"), "utf8")).includes(
        "torn",
      ),
  );
  check(
    "an orphan thumbnail is removed at load",
    !existsSync(resolve(store, "thumbnails/orphan.jpg")),
  );
  const modes = {
    directory: (await mode(store)).toString(8),
    timeline: (await mode(resolve(store, "timeline.jsonl"))).toString(8),
    lock: (await mode(resolve(store, "timeline.lock"))).toString(8),
    thumbnails: (await mode(resolve(store, "thumbnails"))).toString(8),
  };
  check(
    "store directory is 0700 and its files 0600",
    modes.directory === "700" &&
      modes.thumbnails === "700" &&
      modes.timeline === "600" &&
      modes.lock === "600",
    modes,
  );

  // ---------- per-session scoping ----------
  const listA = await activity(agentA);
  const listB = await activity(agentB);
  check(
    "macos_activity returns only the caller's own entries",
    listA.entries.length > 0 &&
      listA.entries.every((entry) => entry.session === sessionA) &&
      listB.entries.length > 0 &&
      listB.entries.every((entry) => entry.session === sessionB) &&
      !listA.entries.some(
        (entry) => entry.summary === "Presses B for the activity test",
      ) &&
      !listB.entries.some((entry) => String(entry.summary).includes("A")),
    { a: listA.entries.length, b: listB.entries.map((entry) => entry.summary) },
  );
  check(
    "seeded entries from another session are not returned",
    !listA.entries.some((entry) => entry.session === "seed-session"),
  );

  // ---------- optional thumbnails ----------
  if (permissions.screenRecording !== true)
    blocked.push({
      check: "thumbnails",
      reason: "the test worker has no Screen Recording permission",
    });
  else {
    await settings({ thumbnails: true });
    await press(agentA, "Press A", "Presses A with thumbnails on");
    const entryId = String(
      (
        await until(storeEntries, (rows) =>
          rows.some(
            (entry) => entry.summary === "Presses A with thumbnails on",
          ),
        )
      ).value.find((entry) => entry.summary === "Presses A with thumbnails on")
        ?.id,
    );
    const thumbnail = resolve(store, `thumbnails/${entryId}.jpg`);
    const appeared = await until(
      () => existsSync(thumbnail),
      (value) => value,
      5000,
    );
    const size = appeared.ok
      ? execFileSync(
          "sips",
          ["-g", "pixelWidth", "-g", "pixelHeight", thumbnail],
          { encoding: "utf8" },
        )
      : "";
    const [width, height] = [
      Number(size.match(/pixelWidth: (\d+)/)?.[1]),
      Number(size.match(/pixelHeight: (\d+)/)?.[1]),
    ];
    if (appeared.ok) await copyFile(thumbnail, resolve(dir, "thumbnail.jpg"));
    check(
      "with thumbnails on, a low-resolution 0600 JPEG of the target window is saved",
      appeared.ok &&
        Math.max(width, height) <= 320 &&
        width > 0 &&
        (await mode(thumbnail)) === 0o600,
      { width, height, mode: (await mode(thumbnail)).toString(8) },
    );
    const listed = (await activity(agentA)).entries.find(
      (entry) => entry.summary === "Presses A with thumbnails on",
    );
    check(
      "macos_activity names the thumbnail file",
      listed?.thumbnail === `thumbnails/${entryId}.jpg`,
      listed,
    );
    await settings({ thumbnails: false });
    await workerRequest("activity", { operation: "status" });
    const remaining = (
      await until(
        () => readdir(resolve(store, "thumbnails")),
        (names) => names.length === 0,
        3000,
      )
    ).value;
    check(
      "turning thumbnails off deletes them",
      remaining.length === 0,
      remaining,
    );
  }

  // ---------- keep-awake ----------
  const own = () => assertions().filter((item) => item.pid === workerPid);
  const during = own();
  const awake = (await feedback(agentA)).keepAwake;
  evidence.assertionsDuring = during;
  check(
    "an idle-system-sleep assertion is held during the task",
    during.some(
      (item) =>
        item.type === "PreventUserIdleSystemSleep" &&
        item.name === awake.assertionName,
    ) && awake.systemSleepPrevented,
    { during, awake },
  );
  check(
    "display sleep is not prevented by default",
    !during.some((item) => item.type === "PreventUserIdleDisplaySleep") &&
      !awake.displaySleepPrevented,
  );
  check(
    "the assertion name names no app or summary",
    !/Activity Fixture|Presses/.test(awake.assertionName),
    awake.assertionName,
  );
  const refused = await call(agentA, "js", {
    code: "try { await cua.keepDisplayAwake(true); nodeRepl.write('allowed') } catch (error) { nodeRepl.write(String(error.code) + ' ' + String(error.message)) }",
  });
  check(
    "a display request is refused unless the user's policy allows it",
    refused.text.includes("display_awake_not_allowed"),
    refused.text.slice(-300),
  );
  await settings({ displayAwakeAllowed: true });
  const allowed = await call(agentA, "js", {
    code: "nodeRepl.write(JSON.stringify(await cua.keepDisplayAwake(true)))",
  });
  const displayOn = own();
  check(
    "with the policy on, the caller's request keeps the display on",
    allowed.text.includes('"displaySleepPrevented":true') &&
      displayOn.some((item) => item.type === "PreventUserIdleDisplaySleep"),
    { text: allowed.text.slice(-300), displayOn },
  );
  await call(agentA, "turn_ended", { hook_event_name: "Stop" });
  const afterA = await feedback(agentB);
  const finishA = afterA.presence.visible.find(
    (notice) => notice.kind === "finish" && notice.session === sessionA,
  );
  check(
    "a completion notice follows the task's end",
    finishA?.text === "Activity Agent A finished using Activity Fixture",
    afterA.presence.visible,
  );
  check(
    "another session's task keeps the Mac awake; the ended task's display request is gone",
    own().some((item) => item.type === "PreventUserIdleSystemSleep") &&
      !own().some((item) => item.type === "PreventUserIdleDisplaySleep") &&
      !afterA.cursors.some((cursor) => cursor.session === sessionA) &&
      afterA.cursors.some((cursor) => cursor.session === sessionB),
    { assertions: own(), cursors: afterA.cursors },
  );
  await call(agentB, "turn_ended", { hook_event_name: "Stop" });
  const released = await until(
    () => own(),
    (value) => value.length === 0,
    4000,
  );
  check(
    "no assertion remains once every task ended",
    released.ok &&
      (await feedback(agentB)).keepAwake.systemSleepPrevented === false,
    released.value,
  );
  await press(agentA, "Press A", "Starts a new task");
  const newTask = await feedback(agentA);
  check(
    "a new task shows a new notice and takes the assertion again",
    newTask.presence.visible.some(
      (notice) => notice.kind === "start" && notice.session === sessionA,
    ) && own().some((item) => item.type === "PreventUserIdleSystemSleep"),
    { visible: newTask.presence.visible, assertions: own() },
  );
  const idle = await until(
    async () => ({
      feedback: (await feedback(agentA)).keepAwake,
      assertions: own(),
    }),
    (value) => value.feedback.idleReleased && value.assertions.length === 0,
    12000,
  );
  check(
    "an idle task releases the assertion (E2E idle limit 6 s)",
    idle.ok,
    idle.value,
  );
  await press(agentA, "Press A", "Acts after the idle release");
  check(
    "the next action takes the assertion again",
    own().some((item) => item.type === "PreventUserIdleSystemSleep"),
    own(),
  );

  // ---------- Timeline window (test transport: behind other windows, no activation) ----------
  const frontBefore = frontmostApp();
  await sleep(200); // the last batch reaches the file
  const opened = await workerRequest("activity", { operation: "open_window" });
  const total = (await storeEntries()).length;
  check(
    "the Timeline window opens without becoming key",
    opened.result?.open === true &&
      opened.result?.isKey === false &&
      opened.result?.rows === total,
    { window: opened.result, total },
  );
  const ax = timelineAx(String(workerPid), "rows");
  evidence.timelineAX = ax;
  const axTrusted = ax.trusted === true;
  if (!axTrusted)
    blocked.push({
      check: "Timeline window through Accessibility",
      reason:
        "this test process has no Accessibility permission (TimelineAX reports trusted:false)",
    });
  else
    check(
      "Accessibility sees the Timeline table and its count",
      ax.window === true &&
        Number(ax.rows) > 0 &&
        ax.count === `${total} actions` &&
        ax.main === false,
      ax,
    );
  const countA = (await storeEntries()).filter(
    (entry) => entry.session === sessionA,
  ).length;
  const filtered = await workerRequest("activity", {
    operation: "filter_window",
    session: sessionA,
  });
  check(
    "filtering by session shows only that session",
    filtered.result?.rows === countA,
    { rows: filtered.result?.rows, countA },
  );
  if (axTrusted) {
    const filteredAx = timelineAx(String(workerPid), "rows");
    check(
      "Accessibility sees the filtered rows",
      filteredAx.count === `${countA} actions`,
      filteredAx,
    );
    const exported = timelineAx(String(workerPid), "press", "Export JSON…");
    const exportPath = resolve(store, "export.json");
    const exportReady = await until(
      () => existsSync(exportPath),
      (value) => value,
      3000,
    );
    const document = exportReady.ok
      ? (JSON.parse(await readFile(exportPath, "utf8")) as {
          entries: Record<string, unknown>[];
        })
      : { entries: [] };
    check(
      "Export JSON writes the shown rows to a 0600 file",
      exported.pressed === true &&
        document.entries.length === countA &&
        document.entries.every((entry) => entry.session === sessionA) &&
        (await mode(exportPath)) === 0o600,
      { pressed: exported.pressed, entries: document.entries.length },
    );
    const clear = timelineAx(String(workerPid), "press", "Clear History…");
    const confirm = timelineAx(
      String(workerPid),
      "press-sheet",
      "Clear History",
    );
    const cleared = await until(
      storeEntries,
      (value) => value.length === 0,
      4000,
    );
    const clearedState = await workerRequest("activity", {
      operation: "window_state",
    });
    check(
      "Clear History (after confirmation) empties the store, its file and the window",
      clear.pressed === true &&
        confirm.pressed === true &&
        cleared.ok &&
        (await stat(resolve(store, "timeline.jsonl"))).size === 0 &&
        clearedState.result?.rows === 0 &&
        (await activity(agentA)).entries.length === 0,
      { clear, confirm, state: clearedState.result },
    );
    check(
      "the export holds no secret either",
      (await secretsOnDisk(store)).length === 0,
    );
  }
  await workerRequest("activity", { operation: "close_window" });
  const frontAfter = frontmostApp();
  check(
    "opening and using the Timeline window did not change the frontmost app",
    frontAfter.pid === frontBefore.pid ||
      !/macos-computer-use/.test(frontAfter.bundleId),
    { frontBefore, frontAfter },
  );
  const notAgent = await call(agentA, "macos_activity", { limit: 5 });
  check(
    "agents have no way to clear or export history",
    notAgent.ok &&
      (await workerRequest("activity", { operation: "clear" })).ok === false,
  );

  // ---------- the mcu CLI records its own summary ----------
  const cli = spawnSync(
    "node",
    [
      resolve(root, "dist/cli.js"),
      "click",
      fixtureId,
      "--title",
      "Press B",
      "--no-launch",
      "--summary",
      "Presses B through mcu",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, MACOS_COMPUTER_USE_SOCKET_PATH: socket },
    },
  );
  const cliEntry = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Presses B through mcu"),
    )
  ).value.find((entry) => entry.summary === "Presses B through mcu");
  check(
    "mcu --summary lands in the timeline under the mcu client",
    cli.status === 0 &&
      cliEntry?.client === "mcu" &&
      cliEntry.operation === "click" &&
      cliEntry.outcome === "ok",
    { exit: cli.status, stderr: cli.stderr.slice(-400), entry: cliEntry },
  );

  // ---------- retention by count ----------
  await settings({ maxEntries: 20 });
  for (let step = 0; step < 25; step++) {
    const current = await observe(agentA);
    await call(agentA, "macos_set_value", {
      observationId: current.observationId,
      elementId: field(current.elements, "B"),
      text: `retention ${step}`,
      summary: `Retention step ${step}`,
    });
  }
  const retained = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Retention step 24"),
    )
  ).value;
  const listed = (await activity(agentA)).entries.map((entry) => entry.summary);
  check(
    "the store keeps at most the limit plus 10% and reads return the limit",
    retained.length <= 22 &&
      listed.length === 20 &&
      listed.includes("Retention step 24") &&
      !listed.includes("Retention step 0"),
    { file: retained.length, listed: listed.length },
  );

  // ---------- Stop releases the assertion (opens the status-item menu: foreground runs only) ----------
  if (!foregroundTests)
    blocked.push({
      check: "Stop all computer use releases the assertion",
      reason: `${foregroundSkipReason} (presses the status-item menu, whose tracking receives the user's input)`,
    });
  else {
    const menuControl = resolve(root, "build/MenuControl");
    execFileSync("xcrun", [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      resolve(root, "e2e/MenuControl.swift"),
      "-o",
      menuControl,
    ]);
    signForTests(menuControl);
    await press(agentA, "Press A", "Acts before Stop");
    const held = own().some(
      (item) => item.type === "PreventUserIdleSystemSleep",
    );
    const menu = (title: string) =>
      JSON.parse(
        spawnSync(menuControl, [title, String(workerPid)], {
          encoding: "utf8",
        }).stdout || "{}",
      ) as { pressed?: boolean };
    const stopped = menu("Stop all computer use");
    const releasedByStop = await until(
      () => own(),
      (value) => value.length === 0,
      4000,
    );
    const resumed = menu("Resume computer use");
    const resumedState = await until(
      async () => (await workerRequest("feedback")).result ?? {},
      (value) => value.paused === false,
      4000,
    );
    check(
      "Stop all computer use releases the assertion",
      held &&
        stopped.pressed === true &&
        releasedByStop.ok &&
        resumed.pressed === true &&
        resumedState.ok,
      {
        held,
        stopped,
        resumed,
        after: releasedByStop.value,
        paused: resumedState.value.paused,
      },
    );
    if (!resumedState.ok)
      throw new Error(
        "Resume was pressed but the worker did not report paused=false",
      );
  }

  // ---------- a crashed worker holds no assertion ----------
  await press(agentA, "Press A", "Acts before the crash test");
  const beforeCrash = own();
  await waitForConsentSettled(
    async () => (await workerRequest("permissions")).result ?? {},
  );
  process.kill(workerPid, "SIGKILL");
  const dead = await until(
    () => {
      try {
        process.kill(workerPid, 0);
        return false;
      } catch {
        return true;
      }
    },
    (value) => value,
    5000,
  );
  const afterCrash = await until(
    () => assertions().filter((item) => item.pid === workerPid),
    (value) => value.length === 0,
    6000,
  );
  check(
    "powerd drops a crashed worker's assertion",
    beforeCrash.some((item) => item.type === "PreventUserIdleSystemSleep") &&
      dead.ok &&
      afterCrash.ok,
    { beforeCrash, afterCrash: afterCrash.value },
  );
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  await removeStoppedSocket(socket, () => workerRequest("permissions"));

  // ---------- Reduce Motion (simulated: system settings are never changed) ----------
  // Its store path is a symbolic link: the worker refuses it, reports why and still acts.
  const linkTarget = resolve(dir, "link-target");
  await mkdir(linkTarget, { recursive: true });
  await symlink(linkTarget, reduceMotionStore);
  const reduced = await connect("Activity Agent C", {
    MACOS_COMPUTER_USE_WORKER_MODE: "stdio",
    MACOS_COMPUTER_USE_ACTIVITY_DIR: reduceMotionStore,
    MACOS_COMPUTER_USE_E2E_REDUCE_MOTION: "1",
  });
  clients.push(reduced);
  const reducedClick = await press(
    reduced,
    "Press B",
    "Presses B with Reduce Motion",
  );
  const calm = await feedback(reduced);
  const calmCursor = calm.cursors[0];
  evidence.reduceMotion = { feedback: calm.reduceMotion, cursor: calmCursor };
  check(
    "Reduce Motion: the cursor jumps and thinks without motion",
    reducedClick.ok &&
      calm.reduceMotion.enabled === true &&
      calm.reduceMotion.source === "test_override" &&
      calmCursor?.lastMove === "jump" &&
      calmCursor?.motion === "thinking_static",
    { reduceMotion: calm.reduceMotion, cursor: calmCursor },
  );
  // This worker's store has default settings: notices are off and nothing is shown or kept.
  const presence = calm.presence as unknown as {
    enabled: boolean;
    visible: unknown[];
    recent: unknown[];
    announced: Record<string, unknown>;
  };
  check(
    "notices are off by default: no notice, no bookkeeping",
    presence.enabled === false &&
      presence.visible.length === 0 &&
      presence.recent.length === 0 &&
      Object.keys(presence.announced).length === 0,
    presence,
  );
  const refusedStore = calm.activity;
  check(
    "a symbolic link at the store path is refused and reported; the action still succeeds",
    reducedClick.ok &&
      /activity_storage_refused/.test(refusedStore.storageError ?? "") &&
      (await readdir(linkTarget)).length === 0,
    {
      storageError: refusedStore.storageError,
      target: await readdir(linkTarget),
    },
  );
  await call(reduced, "turn_ended", { hook_event_name: "Stop" });
} catch (error) {
  failure = String(error instanceof Error ? error.stack : error);
  console.error(failure);
} finally {
  for (const client of clients) await client.close().catch(() => {});
  if (existsSync(socket)) {
    await workerRequest("shutdown_if_idle").catch(() => {});
    await removeStoppedSocket(socket, () => workerRequest("permissions"));
  }
  fixture?.kill();
  try {
    evidence.focus = assertUserFocusKept(focusAtStart, "activity");
    check("no test app took the foreground", true, evidence.focus);
  } catch (error) {
    check("no test app took the foreground", false, String(error));
  }
  const failed = checks.filter((item) => !item.passed);
  outcome =
    !failure && checks.length > 0 && failed.length === 0 ? "passed" : "failed";
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      redact({
        outcome,
        failure,
        passed: checks.length - failed.length,
        failed: failed.length,
        blocked,
        checks,
        evidence,
        steps,
      }),
      null,
      2,
    ),
  );
  await rm(resolve(dir, "store-reduce-motion"), {
    recursive: true,
    force: true,
  }).catch(() => {});
  console.log(
    JSON.stringify({
      outcome,
      passed: checks.length - failed.length,
      failed: failed.map((item) => item.check),
      blocked: blocked.map((item) => item.check),
      artifact: dir,
    }),
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
