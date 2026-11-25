// Repeat: bun run build && bun e2e/intervention.ts
// Builds the included fixture itself: the gate splits suites over two VMs in any order.
// Requires the signed worker's Accessibility grant. Uses only two included fixture instances.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { buildFixture } from "./native-fixture.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/intervention-${Date.now()}`);
await mkdir(dir, { recursive: true });
// The Rust worker defaults to foreground mode Never, which would refuse activate_app before the
// intervention check this suite asserts. Its isolated daemon gets a private Always policy.
const foregroundPolicy = resolve(dir, "foreground-policy.json");
await writeFile(
  foregroundPolicy,
  `${JSON.stringify({ mode: "always", idleSeconds: 30 })}\n`,
  { mode: 0o600 },
);
process.env.MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE ??= foregroundPolicy;
process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
// An isolated daemon on this run's private socket.
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const { NativeWorker, NativeError } = await import("../src/native.js");
const publicClient = new Client({
  name: "intervention-production-mcp",
  version: "1",
});
async function publicObservation() {
  const result = await publicClient.callTool({
    name: "macos_observe",
    arguments: { app: String(pids[0]), format: "json" },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const data = (
    result.structuredContent as {
      data: { observationId: string; app: { pid: number } };
    }
  ).data;
  assert.equal(data.app.pid, pids[0]);
  assert.equal(typeof data.observationId, "string");
  return data.observationId;
}
const workers = [new NativeWorker(), new NativeWorker(), new NativeWorker()];
const [a, b, c] = workers as [
  InstanceType<typeof NativeWorker>,
  InstanceType<typeof NativeWorker>,
  InstanceType<typeof NativeWorker>,
];
const records: { step: string; value?: unknown }[] = [];
const record = (step: string, value?: unknown) => records.push({ step, value });
const fixtureApp = await buildFixture(root);
const pids: number[] = [];
const injector = resolve(dir, "external-input");
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "pipe",
});
type State = {
  pid: number;
  clicks: number;
  events: { type: number; key?: number; flags?: number }[];
};
type Observation = {
  observationId: string;
  elements: { elementId: string; role: string; title: string }[];
  windows: {
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
  intervention: {
    available: boolean;
    generation: string;
    requiresRequery: boolean;
    quietRemainingMs: number;
    lastSource: string;
  };
};
const state = async (index = 0): Promise<State> =>
  JSON.parse(await readFile(resolve(dir, `fixture-${index}.json`), "utf8"));
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
) {
  const end = Date.now() + 5000;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < end, JSON.stringify(value));
    await Bun.sleep(30);
  }
}
const observe = async (worker = a, index = 0) =>
  (await worker.request("observe", {
    app: String(pids[index]),
  })) as unknown as Observation;
const click = (worker: typeof a, snapshot: Observation) => {
  const button = snapshot.elements.find(
    (element) => element.role === "AXButton" && element.title === "Increment",
  );
  assert.ok(button, JSON.stringify(snapshot.elements));
  return worker.request("act", {
    observationId: snapshot.observationId,
    operation: "click",
    elementId: button.elementId,
    delivery: "background",
  });
};
async function refuses(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof NativeError);
    assert.equal(error.code, code);
    record(code, error.message);
    return true;
  });
}
let passed = false;
try {
  for (let i = 0; i < 2; i++) {
    execFileSync("open", [
      "-g",
      "-n",
      fixtureApp,
      "--args",
      resolve(dir, `fixture-${i}.json`),
    ]);
    const fixture = await until(
      () => state(i).catch(() => ({ pid: 0, clicks: 0, events: [] })),
      (value) => value.pid > 0,
    );
    pids.push(fixture.pid);
  }
  const before = await a.request("permissions");
  assert.equal(before.accessibility, true);
  record("worker and fixture processes", {
    worker: before.pid,
    fixtures: pids,
    buildId: before.buildId,
    bundlePath: before.bundlePath,
  });
  await publicClient.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", process.env),
      stderr: "pipe",
    }),
  );
  // A fixture reports its pid before macOS publishes its Accessibility tree; wait for the control.
  for (const index of [0, 1])
    await until(
      () => observe(a, index),
      (snapshot) =>
        snapshot.elements.some(
          (element) =>
            element.role === "AXButton" && element.title === "Increment",
        ),
    );
  const publicBefore = await publicObservation();
  let first = await observe();
  record("initial input monitor", first.intervention);
  assert.equal(first.intervention.available, true);
  const initialGeneration = first.intervention.generation;
  await a.request("act", {
    observationId: first.observationId,
    operation: "press_key",
    key: "shift",
    durationMs: 60,
    delivery: "background",
  });
  first = await observe();
  assert.equal(
    first.intervention.generation,
    initialGeneration,
    "own input must not interrupt",
  );
  let second = await observe(b);
  const other = await observe(c, 1);
  record("own synthetic input ignored", first.intervention);

  const started = Date.now();
  const pending = a
    .request("act", {
      observationId: first.observationId,
      operation: "press_key",
      key: "shift",
      durationMs: 5000,
      delivery: "background",
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  await until(state, (value) => {
    const last = value.events.filter((event) => event.key === 56).at(-1);
    return Boolean(last && (last.flags ?? 0) & 131072);
  });
  execFileSync(injector, [String(pids[0])]);
  const interrupted = await pending;
  assert.ok(interrupted instanceof NativeError);
  assert.equal(interrupted.code, "user_interaction_active");
  assert.ok(Date.now() - started < 3000, "5-second hold must stop promptly");
  const released = await until(state, (value) => {
    const last = value.events.filter((event) => event.key === 56).at(-1);
    return Boolean(last && !((last.flags ?? 0) & 131072));
  });
  record("external input cancels held Shift and releases it", {
    elapsedMs: Date.now() - started,
    error: interrupted.code,
    events: released.events,
  });
  await refuses(click(b, second), "user_interaction_active");
  second = await observe(b);
  assert.equal(
    second.intervention.requiresRequery,
    true,
    "read during quiet period cannot acknowledge",
  );
  assert.equal(second.intervention.lastSource, "external_process");
  await click(c, other);
  await until(
    () => state(1),
    (value) => value.clicks === 1,
  );
  record("unrelated app remains actionable during intervention");
  await Bun.sleep(850);
  await refuses(click(b, second), "user_intervention_requires_observation");
  const refusedPublic = await publicClient.callTool({
    name: "macos_press_key",
    arguments: { observationId: publicBefore, key: "shift" },
  });
  assert.equal(refusedPublic.isError, true);
  assert.equal(
    (refusedPublic.structuredContent as { error: { code: string } }).error.code,
    "user_intervention_requires_observation",
  );
  await refuses(
    a.request("activate_app", { app: String(pids[0]) }),
    "user_intervention_requires_observation",
  );
  const recovered = await publicClient.callTool({
    name: "macos_press_key",
    arguments: {
      observationId: await publicObservation(),
      key: "shift",
      durationMs: 30,
    },
  });
  assert.notEqual(recovered.isError, true, JSON.stringify(recovered));
  await publicClient.callTool({ name: "turn_ended", arguments: {} });
  record(
    "explicit state read recovers one owner; action refresh cannot recover",
  );
  await refuses(click(b, second), "user_intervention_requires_observation");
  second = await observe(b);
  assert.equal(second.intervention.requiresRequery, false);
  await click(b, second);
  await until(state, (value) => value.clicks === 1);
  record("second owner must independently requery", second.intervention);

  // Input in the other app must not change this app's generation.
  first = await observe();
  execFileSync(injector, [String(pids[1])]);
  await click(a, first);
  await until(state, (value) => value.clicks === 2);
  record("other app input does not invalidate this app");
  first = await observe();
  const mousePath = resolve(dir, "fixture-0.json.mouse.jsonl");
  const mouseEvents = async () =>
    (await readFile(mousePath, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: number });
  const oldMouseCount = (await mouseEvents()).length;
  const bounds = first.windows[0]?.bounds;
  assert.ok(bounds);
  const heldMouse = a
    .request("act", {
      observationId: first.observationId,
      operation: "click",
      delivery: "background",
      x: bounds.X + bounds.Width - 25,
      y: bounds.Y + bounds.Height - 25,
      durationMs: 5000,
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  await until(
    mouseEvents,
    (events) => events.length > oldMouseCount && events.at(-1)?.type === 1,
  );
  execFileSync(injector, [String(pids[0])]);
  const mouseError = await heldMouse;
  assert.ok(mouseError instanceof NativeError);
  assert.equal(mouseError.code, "user_interaction_active");
  const releasedMouse = await until(
    mouseEvents,
    (events) => events.length > oldMouseCount && events.at(-1)?.type === 2,
  );
  record(
    "interrupted mouse hold releases its button",
    releasedMouse.slice(oldMouseCount),
  );
  await Bun.sleep(850);
  for (const worker of workers) {
    await worker.request("turn_ended");
    assert.deepEqual(
      (await worker.request("feedback")).interventionMonitors,
      [],
    );
  }
  record("all session monitors released");
  first = await observe();
  assert.equal(first.intervention.available, true);
  assert.notEqual(first.intervention.generation, initialGeneration);
  await click(a, first);
  await until(state, (value) => value.clicks === 3);
  record("new session reacquires a fresh monitor");
  const after = await a.request("permissions");
  assert.deepEqual(after.hardwarePointer, before.hardwarePointer);
  assert.equal(after.frontmostPid, before.frontmostPid);
  assert.equal(after.modifierFlags, before.modifierFlags);
  record("hardware pointer, frontmost app and modifier state preserved");
  passed = true;
} finally {
  await publicClient.close().catch(() => {});
  for (const worker of workers)
    await worker.request("turn_ended").catch(() => {});
  for (const pid of pids) {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
    if (command.includes(fixtureApp) && command.includes(dir))
      process.kill(pid, "SIGTERM");
  }
  await a
    .request("shutdown_if_idle")
    .catch((error) => record("shutdown", String(error)));
  for (const worker of workers) worker.close();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        passed,
        evidence:
          "Real OS-delivered input from a separate process; physical hardware not exercised",
        records,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ passed, artifact: resolve(dir, "result.json") }),
  );
}
