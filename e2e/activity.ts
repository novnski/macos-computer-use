// Repeat inside the reusable VM: bun run vm run 27 activity
// Activity timeline, per-session cursors, presence notices and keep-awake (docs/features/activity.md).
// Two MCP clients drive one private app, then separate private app instances exercise
// Reduce Motion and a refused linked store.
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
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { phase1 } from "./activity-phase-01.js";
import { phase2 } from "./activity-phase-02.js";
import { phase3 } from "./activity-phase-03.js";
import { phase4 } from "./activity-phase-04.js";
import { phase5 } from "./activity-phase-05.js";
import {
  assertUserFocusKept,
  frontmostApp,
  type launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";
import { ensureWorkerDaemon } from "./worker-session.js";

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/activity-${stamp}`);
await mkdir(dir, { recursive: true });
productLaunch(root, "mcp");

// ---------- fixture, AX helper, worker ----------
export const fixtureId = "dev.novnski.macos-computer-use.fixture.activity";
export const fixtureBinary = resolve(root, "build/activity-fixture");
export const timelineAX = resolve(root, "build/timeline-ax");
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
export const fixtureApp = resolve(root, "build/Activity Fixture.app");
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
export const workerApp = await stageTestWorker(root);
export const store = resolve(dir, "store");
export const reduceMotionStore = resolve(dir, "store-reduce-motion");
export const socket = socketPath();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;

// ---------- results ----------
export const checks: { check: string; passed: boolean; detail?: unknown }[] =
  [];
export const blocked: { check: string; reason: string }[] = [];
export const evidence: Record<string, unknown> = {};
export const canary = `zebra-canary-${randomBytes(6).toString("hex")}`;
export const missingCanary = `quokka-canary-${randomBytes(6).toString("hex")}`;
export const redact = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value ?? null)
      .replaceAll(canary, "<canary>")
      .replaceAll(missingCanary, "<canary-2>"),
  );
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail: redact(detail) }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
  return passed;
}
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export async function until<T>(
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
export const day = 86400000;
export const seed = [
  ...Array.from({ length: 5 }, (_, index) => ({
    id: `expired-${index}`,
    t: Date.now() - 40 * day + index,
    time: new Date(Date.now() - 40 * day).toISOString(),
    session: "seed-session",
    client: "Seed",
    app: "Seed App",
    method: "act",
    operation: "click",
    outcome: "success",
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
export async function settings(value: Record<string, unknown>) {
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
export async function storeEntries(): Promise<Record<string, unknown>[]> {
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
export async function filesUnder(path: string): Promise<string[]> {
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
export async function secretsOnDisk(path: string) {
  const hits: string[] = [];
  for (const file of await filesUnder(path)) {
    const bytes = await readFile(file);
    for (const secret of [canary, missingCanary])
      if (bytes.includes(Buffer.from(secret)))
        hits.push(`${file}: ${secret === canary ? "canary" : "canary-2"}`);
  }
  return hits;
}
export const mode = async (path: string) =>
  ((await stat(path).catch(() => null))?.mode ?? 0) & 0o777;

// ---------- process helpers ----------
export type Row = {
  id: number;
  pid: number;
  layer: number;
  alpha: number;
  bounds: Record<string, number>;
};
export const windowList = (): Row[] =>
  JSON.parse(
    execFileSync(fixtureBinary, ["--window-list"], { encoding: "utf8" }),
  );
export type Assertion = { pid: number; type: string; name: string };
export function assertions(): Assertion[] {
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
export const statePath = resolve(dir, "fixture.json");
export type FixtureState = {
  pid: number;
  windows: number[];
  cover: number;
  presses: number[];
  values: string[];
  active: boolean;
};
export const fixtureState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8").catch(() => "{}"));
export let command = 0;
export const fixtureCommand = (text: string) =>
  writeFile(`${statePath}.cmd.${String(++command).padStart(4, "0")}`, text);
export function timelineAx(...args: string[]) {
  const run = spawnSync(timelineAX, args, { encoding: "utf8" });
  try {
    return JSON.parse(run.stdout) as Record<string, unknown>;
  } catch {
    return { error: run.stderr || run.stdout };
  }
}
/** One request on its own daemon connection (its own worker session). */
export async function workerRequest(
  method: string,
  args: Record<string, unknown> = {},
): Promise<{
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string };
}> {
  if (method !== "permissions" && method !== "shutdown_if_idle")
    await ensureWorkerDaemon(root, socket);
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
export type Result = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
  text: string;
};
export const baseEnv = {
  ...(process.env as Record<string, string>),
  MACOS_COMPUTER_USE_APP_PATH: workerApp,
};
export async function connect(name: string, env: Record<string, string>) {
  const client = new Client({ name, version: "1.0" });
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", { ...baseEnv, ...env }),
      stderr: "pipe",
    }),
  );
  return client;
}
export const steps: unknown[] = [];
export async function call(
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
export type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
export async function observe(client: Client) {
  const result = await call(client, "macos_observe", { app: fixtureId });
  if (!result.ok) throw new Error(`observe failed: ${result.error?.code}`);
  return result.data as {
    observationId: string;
    elements: Element[];
    windows: { windowId: number }[];
  };
}
export const byTitle = (elements: Element[], title: string) => {
  const found = elements.find((item) => item.title === title);
  if (!found) throw new Error(`no element titled ${title}`);
  return found.elementId;
};
/** The text field in the same window as "Press <name>" (observations list windows front to back). */
export const field = (elements: Element[], name: "A" | "B") => {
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
export async function press(client: Client, title: string, summary: string) {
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
export type Cursor = {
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
export type Notice = {
  kind: string;
  session: string;
  client: string;
  text: string;
  windowId: number;
  visible: boolean;
  nonActivating: boolean;
  ignoresMouse: boolean;
};
export type Feedback = {
  settings: Record<string, unknown>;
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
export const feedback = async (client: Client) =>
  (await call(client, "macos_feedback")).data as unknown as Feedback;
export async function activity(client: Client, limit = 200) {
  const result = await call(client, "macos_activity", { limit });
  if (!result.ok || !Array.isArray(result.data?.entries))
    throw new Error(`activity read failed: ${JSON.stringify(result.error)}`);
  return result.data as { entries: Record<string, unknown>[] };
}

export const focusAtStart = frontmostApp();
export let outcome = "failed";
export let failure: string | undefined;
export let fixture: Awaited<ReturnType<typeof launchInBackground>> | undefined;
export const clients: Client[] = [];
export let workerPid = 0;
try {
  const { agentA, agentB, permissions, sessionA, sessionB, beforeCover } =
    await phase1({
      get fixture() {
        return fixture;
      },
      set fixture(value) {
        fixture = value;
      },
      fixtureApp,
      statePath,
      fixtureState,
      until,
      socket,
      store,
      connect,
      clients,
      check,
      call,
      get workerPid() {
        return workerPid;
      },
      set workerPid(value) {
        workerPid = value;
      },
      evidence,
      press,
      activity,
      feedback,
      windowList,
      fixtureCommand,
      sleep,
    });
  await phase2({
    beforeCover,
    blocked,
    fixtureCommand,
    until,
    feedback,
    agentA,
    sessionA,
    check,
    observe,
    field,
    call,
    canary,
    fixtureState,
    sleep,
    missingCanary,
    byTitle,
    fixtureId,
    evidence,
    redact,
    storeEntries,
    secretsOnDisk,
    store,
    mode,
    activity,
    agentB,
    sessionB,
  });
  const { own, frontBefore, axTrusted, countA } = await phase3({
    permissions,
    blocked,
    settings,
    press,
    agentA,
    until,
    storeEntries,
    store,
    dir,
    check,
    mode,
    activity,
    workerRequest,
    assertions,
    get workerPid() {
      return workerPid;
    },
    set workerPid(value) {
      workerPid = value;
    },
    feedback,
    evidence,
    call,
    agentB,
    sessionA,
    sessionB,
    sleep,
    timelineAx,
  });
  const { linkTarget } = await phase4({
    axTrusted,
    timelineAx,
    get workerPid() {
      return workerPid;
    },
    set workerPid(value) {
      workerPid = value;
    },
    check,
    countA,
    store,
    until,
    sessionA,
    mode,
    storeEntries,
    workerRequest,
    activity,
    agentA,
    secretsOnDisk,
    frontBefore,
    call,
    root,
    fixtureId,
    socket,
    settings,
    observe,
    field,
    blocked,
    press,
    own,
    assertions,
    clients,
    dir,
    reduceMotionStore,
    fixtureState,
  });
  await phase5({
    connect,
    reduceMotionStore,
    clients,
    press,
    feedback,
    evidence,
    check,
    linkTarget,
    call,
    dir,
    until,
    fixtureState,
    fixtureCommand,
    windowList,
    observe,
  });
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
