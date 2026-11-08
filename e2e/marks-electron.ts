// Failure contract: initial input acknowledgements may have no native effect. Exercise
// each route once, retain native replies/DOM receipts, and never replay an uncertain action.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { buildElectronFixture } from "./electron-fixture.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import {
  endFixturesOnExit,
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "guest-only");
const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/marks-electron-${Date.now()}`);
await mkdir(dir, { recursive: true });
const statePath = resolve(dir, "electron.json");
const socket = socketPath("marks-electron.sock");
await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const client = new Client({ name: "marks-electron-e2e", version: "1" });
const records: unknown[] = [];
const checks: { name: string; passed: boolean }[] = [];
let app: BackgroundApp | undefined;
let workerPid = 0;
let outcome = "failed";
let failure: string | undefined;
type Rect = { x: number; y: number; width: number; height: number };
type Element = {
  role: string;
  title?: string;
  description?: string;
  elementId: string;
  bounds?: Rect;
};
type Observation = {
  observationId: string;
  elements: Element[];
  marks?: { items: { id: string; bounds: Rect }[] };
};
type State = {
  pid: number;
  ready: boolean;
  revealed: boolean;
  counter: number;
  clicks: string[];
  value: string;
  canvasClicks: string[];
  canvasControls?: { key: string; rect: Rect }[];
};
async function call(name: string, args: Record<string, unknown>) {
  const reply = await client.callTool({ name, arguments: args });
  const content = reply.structuredContent as
    | { data?: Record<string, unknown>; error?: unknown }
    | undefined;
  const text = reply.content.find((x) => x.type === "text");
  const data =
    content?.data ?? JSON.parse(text?.type === "text" ? text.text : "{}");
  records.push({
    name,
    args,
    data,
    error: content?.error,
    isError: reply.isError,
  });
  assert(!reply.isError, JSON.stringify(reply));
  return data;
}
const state = async () =>
  JSON.parse(await readFile(statePath, "utf8")) as State;
async function until<T>(
  read: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeout = 5000,
) {
  const end = Date.now() + timeout;
  let last: T | undefined;
  while (Date.now() < end) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch {}
    await Bun.sleep(100);
  }
  return last;
}
const observe = async (marks = false) =>
  (await call("macos_observe", {
    app: String((await state()).pid),
    ...(marks ? { marks: true } : {}),
  })) as unknown as Observation;
const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
async function check(name: string, predicate: (s: State) => boolean) {
  const s = await until(state, predicate, 3000);
  checks.push({ name, passed: !!s && predicate(s) });
  records.push({ name, state: s });
}
try {
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", process.env as Record<string, string>),
      stderr: "pipe",
    }),
  );
  workerPid = Number((await call("macos_permissions", {})).pid);
  const before = frontmostApp();
  const desk = await call("macos_agent_desk", {
    action: "enable",
    width: 1920,
    height: 1080,
    hiDPI: true,
  });
  const bounds = (desk.display as { bounds: Rect }).bounds;
  const fixture = await buildElectronFixture(root);
  assert(!("blocked" in fixture), JSON.stringify(fixture));
  endFixturesOnExit(resolve(root, "build"));
  app = await launchInBackground(
    fixture.app,
    [
      statePath,
      "--use-mock-keychain",
      "--password-store=basic",
      `--at=${bounds.x + 40},${bounds.y + 40}`,
    ],
    async () => (await state()).pid,
    30000,
  );
  const ready = await until(
    state,
    (s) => s.ready && (s.canvasControls?.length ?? 0) === 3,
    20000,
  );
  assert(ready?.ready);
  await call("macos_agent_desk", { action: "move", app: String(ready.pid) });
  await writeFile(`${statePath}.cmd`, "reveal");
  await until(state, (s) => s.revealed);
  let o = await until(
    () => observe(),
    (o) =>
      o.elements.some((e) => e.role === "AXButton" && e.title === "Increment"),
    10000,
  );
  assert(o);
  const increment = o.elements.find(
    (e) => e.role === "AXButton" && e.title === "Increment",
  );
  assert(increment);
  await call("macos_click", {
    observationId: o.observationId,
    elementId: increment.elementId,
  });
  await check("initial AX press", (s) => s.counter === 1);
  o = await observe();
  const second = o.elements.find(
    (e) => e.role === "AXButton" && e.title === "Second Button",
  );
  assert(second?.bounds);
  await call("macos_click", {
    observationId: o.observationId,
    ...center(second.bounds),
  });
  await check("initial coordinate click", (s) => s.clicks.includes("second"));
  o = await observe();
  const field = o.elements.find((e) => e.role === "AXTextField");
  assert(field?.bounds);
  await call("macos_click", {
    observationId: o.observationId,
    ...center(field.bounds),
  });
  o = await observe();
  await call("macos_type_text", {
    observationId: o.observationId,
    text: "hello marks",
  });
  await check("initial field input", (s) => s.value === "hello marks");
  o = await observe(true);
  const green = (await state()).canvasControls?.find(
    (c) => c.key === "canvas-green",
  );
  assert(green);
  const mark = o.marks?.items.find((m) => {
    const p = center(m.bounds);
    return (
      p.x >= green.rect.x &&
      p.x <= green.rect.x + green.rect.width &&
      p.y >= green.rect.y &&
      p.y <= green.rect.y + green.rect.height
    );
  });
  assert(mark);
  await call("macos_click", {
    observationId: o.observationId,
    markId: mark.id,
  });
  await check("initial canvas mark", (s) =>
    s.canvasClicks.includes("canvas-green"),
  );
  assertUserFocusKept(before, "initial Electron input");
  assert(
    checks.every((c) => c.passed),
    JSON.stringify(checks),
  );
  outcome = "passed";
} catch (error) {
  failure = String(error);
  process.exitCode = 1;
} finally {
  app?.kill();
  await Bun.sleep(300);
  await call("macos_agent_desk", { action: "disable" }).catch(() => {});
  await call("turn_ended", {}).catch(() => {});
  await client.close().catch(() => {});
  await waitForConsentSettled(() => queryWorker("permissions", socket));
  // This suite's daemon must not outlive it: a worker left running keeps its resources
  // (formerly the Agent Desk owner lock) and later suites inherit them.
  const shutdown = await queryWorker("shutdown_if_idle", socket).catch(
    (error) => ({ error: String(error) }),
  );
  let stopped = await removeStoppedSocket(socket, () =>
    queryWorker("permissions", socket),
  );
  records.push({ name: "worker shutdown", workerPid, shutdown, stopped });
  checks.push({
    name: "the suite's worker stopped when idle",
    passed: stopped,
  });
  if (!stopped && workerPid > 0) {
    try {
      process.kill(workerPid, "SIGTERM");
    } catch {}
    stopped = await removeStoppedSocket(
      socket,
      () => queryWorker("permissions", socket),
      5000,
    );
    records.push({ name: "worker terminated", workerPid, stopped });
  }
  if (outcome === "passed" && !checks.every((c) => c.passed)) {
    outcome = "failed";
    process.exitCode = 1;
  }
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ outcome, failure, checks, records }, null, 2),
  );
  console.log(JSON.stringify({ outcome, failure, checks, artifact: dir }));
  // Always end once the result is reported: an open handle (the fixture's child process, the MCP
  // transport) once kept a failed run alive until the VM session was killed (W10, 2026-11-07).
  process.exit(outcome === "passed" ? 0 : 1);
}
