// VM-only native preference/AX E2E. No mocked cache, granted permissions or synthetic actions.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import {
  productAppPath,
  rustBuildManifest,
} from "../scripts/product-entrypoints.js";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { buildCaptureFixture } from "./rust-capture-fixture.js";
import type { CaptureFixture } from "./rust-capture-readiness.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { engineWire } from "./rust-recording-wire.js";
import { socketPath } from "./socket-dir.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run via vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-policy-cache-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
const domain = `dev.novnski.macos-computer-use.policy-cache.${process.pid}`;
const bundle = "dev.novnski.macos-computer-use.policy-cache-fixture";
const shortSocket = socketPath("policy.sock");
const socket = resolve(realpathSync(dirname(shortSocket)), "policy.sock");
const ready = resolve(privateDirectory, "ready");
const stop = resolve(privateDirectory, "stop");
const settings = resolve(privateDirectory, "policy.plist");
const session = "policy-cache-native-e2e";
const fixtures: CaptureFixture[] = [];
const receipts: unknown[] = [];
const timings: number[] = [];
const originalFocus = frontmostApp();
let outcome = "failed";
let enrolled = false;
let stderr = "";
type Cache = {
  warm: boolean;
  parked: boolean;
  activeConsumers: number;
  activePins: number;
  preferenceReads: number;
  categoryReads: number;
  workerWakeups: number;
  generation: number;
};
type Observation = {
  observationId: string;
  elements: { id: string; identifier?: string }[];
};
const env = privateEngineEnvironment(root, {
  ...process.env,
  MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
  MACOS_COMPUTER_USE_READY_FILE: ready,
  MACOS_COMPUTER_USE_STOP_FILE: stop,
  MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
  MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDirectory, "trace.jsonl"),
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
});
const engine = spawn(appBinary(root), ["--engine-host"], {
  env,
  cwd: root,
  stdio: ["pipe", "pipe", "pipe"],
});
engine.stdout.resume();
engine.stderr.on("data", (value) => {
  stderr = `${stderr}${String(value)}`.slice(-16_000);
});
const wire = engineWire(socket);
async function call(request: object) {
  const reply = await wire.call(session, request, 15_000).reply;
  receipts.push({ request, reply });
  await writeFile(
    resolve(artifact, "receipts.json"),
    JSON.stringify(receipts, null, 2),
  );
  return reply;
}
// The cancel EOF acknowledges pre-admission cancellation for this exact id; then send the
// real desktop read once. This does not claim to interrupt an in-flight policy refresh.
async function acknowledgedCancelledDesktopRead(pid: number) {
  const id = randomUUID();
  await wire.cancel(id);
  const started = performance.now();
  const request = {
    method: "desktop_read",
    kind: "menu_extras",
    target: { kind: "pid", pid },
    includeMenus: false,
    limit: 20,
  };
  const reply = await new Promise<Awaited<ReturnType<typeof call>>>(
    (resolveReply, reject) => {
      const connection = createConnection(socket);
      let bytes = "";
      let finished = false;
      const done = (
        error?: Error,
        value?: Awaited<ReturnType<typeof call>>,
      ) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        connection.destroy();
        if (error) reject(error);
        else if (value) resolveReply(value);
        else reject(new Error("missing cancelled desktop reply"));
      };
      const timer = setTimeout(
        () => done(new Error("cancelled desktop read did not retire")),
        3000,
      );
      connection.on("error", (error) => done(error));
      connection.on("connect", () =>
        connection.write(
          `${JSON.stringify({
            op: "call",
            id,
            session_id: session,
            timeout_ms: 10_000,
            trace: { traceId: randomUUID(), spanId: randomUUID() },
            request,
          })}\n`,
        ),
      );
      connection.on("data", (chunk) => {
        bytes += String(chunk);
        if (bytes.length > 128_000)
          return done(new Error("oversized desktop response"));
        const end = bytes.indexOf("\n");
        if (end < 0) return;
        try {
          done(undefined, JSON.parse(bytes.slice(0, end)));
        } catch (error) {
          done(error instanceof Error ? error : new Error(String(error)));
        }
      });
      connection.on("close", () => {
        if (!finished)
          done(new Error("desktop connection closed without response"));
      });
    },
  );
  const elapsedMs = performance.now() - started;
  receipts.push({
    request,
    cancellation: "acknowledged_before_call",
    elapsedMs,
    reply,
  });
  await writeFile(
    resolve(artifact, "receipts.json"),
    JSON.stringify(receipts, null, 2),
  );
  assert.equal(reply.id, id);
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, "cancelled", JSON.stringify(reply));
  assert.equal(reply.data, undefined);
  assert.ok(elapsedMs < 3000, `cancelled desktop read took ${elapsedMs} ms`);
  return { reply, elapsedMs };
}
async function until<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
) {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const value = await read();
    if (accept(value)) return value;
    await Bun.sleep(25);
  }
  throw new Error(`${label}: ${stderr}`);
}
function payload<T>(
  reply: Awaited<ReturnType<typeof call>>,
  method: string,
): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.data?.method, method);
  return reply.data?.data as unknown as T;
}
async function status() {
  return payload<{ policyCache: Cache }>(
    await call({ method: "worker_permissions", recheckScreenCapture: false }),
    "worker_permissions",
  ).policyCache;
}
async function writePolicy(xml: string) {
  await writeFile(
    settings,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>InterfaceSettings</key>${xml}</dict></plist>`,
  );
  execFileSync("defaults", ["import", domain, settings]);
}
try {
  await until(
    async () => existsSync(ready) && existsSync(socket),
    Boolean,
    "app-owned policy engine ready",
  );
  const connected = await call({ method: "session_connected" });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  enrolled = true;
  const baseline = await until(
    status,
    (state) =>
      state.parked && state.activeConsumers === 0 && state.activePins === 0,
    "startup cache parked",
  );
  await Bun.sleep(1300);
  const idle = await status();
  assert.equal(
    idle.preferenceReads,
    baseline.preferenceReads,
    "Idle engine polled preferences",
  );
  assert.equal(idle.categoryReads, baseline.categoryReads);
  assert.equal(
    idle.workerWakeups,
    baseline.workerWakeups,
    "Idle policy worker woke without demand",
  );
  const fixture = await buildCaptureFixture(
    root,
    privateDirectory,
    fixtures,
    "Native Policy Fixture",
    bundle,
    "e2e/BatchFixture.swift",
    [],
    "public.app-category.finance",
  );
  const fixtureState = async () =>
    JSON.parse(await readFile(fixture.state, "utf8")) as {
      pid: number;
      count: number;
    };
  const pid = (await fixtureState()).pid;
  const desktopRead = () =>
    call({
      method: "desktop_read",
      kind: "menu_extras",
      target: { kind: "pid", pid },
      includeMenus: false,
      limit: 20,
    });
  // The cache is parked and older than SETTINGS_CACHE_AGE here; the owner thread must carry
  // the original bounded passive control to request and wait for a refresh.
  const desktopBefore = await status();
  assert.equal(desktopBefore.parked, true);
  assert.equal(desktopBefore.activeConsumers, 0);
  assert.equal(desktopBefore.activePins, 0);
  await Bun.sleep(1300);
  const desktopIdle = await status();
  assert.equal(
    desktopIdle.preferenceReads,
    desktopBefore.preferenceReads,
    "policy refreshed while parked",
  );
  const coldDesktop = await desktopRead();
  const desktopAfter = await status();
  const coldData = payload<{
    items: unknown[];
    errors: unknown[];
    truncated: boolean;
    actionable: boolean;
  }>(coldDesktop, "desktop_read");
  assert.ok(Array.isArray(coldData.items));
  assert.deepEqual(coldData.errors, []);
  assert.equal(coldData.truncated, false);
  assert.equal(coldData.actionable, true);
  assert.ok(
    desktopAfter.preferenceReads > desktopIdle.preferenceReads,
    "desktop read did not refresh expired policy",
  );
  const cancelledDesktop = await acknowledgedCancelledDesktopRead(pid);
  const freshAfterCancel = await desktopRead();
  assert.equal(
    freshAfterCancel.ok,
    true,
    "pre-cancel leaked into a fresh desktop read",
  );
  assert.equal(
    (await fixtureState()).count,
    0,
    "read or cancellation reached the fixture button",
  );
  receipts.push({
    desktopBefore,
    desktopIdle,
    desktopAfter,
    cancelledDesktop,
    freshAfterCancel,
  });
  await writeFile(
    resolve(artifact, "desktop-read-policy.json"),
    JSON.stringify(
      {
        coldDesktop,
        desktopBefore,
        desktopIdle,
        desktopAfter,
        cancelledDesktop,
        freshAfterCancel,
        cancellationScope:
          "acknowledged before admission; in-flight refresh not instrumented",
      },
      null,
      2,
    ),
  );
  const observe = () =>
    call({
      method: "observe",
      target: { kind: "pid", pid },
      limit: 300,
      maxDepth: 14,
      includeBlockers: false,
      requestWebAccessibility: false,
    });
  const policy = () => call({ method: "browser_policy", browser_pid: pid });
  const getObservation = async () =>
    payload<Observation>(await observe(), "observe");
  const firstReply = await until(
    observe,
    (reply) =>
      reply.ok &&
      payload<Observation>(reply, "observe").elements.some(
        (element) => element.identifier === "batch.increment",
      ),
    "real AX fixture tree",
  );
  const first = payload<Observation>(firstReply, "observe");
  const button = first.elements.find(
    (element) => element.identifier === "batch.increment",
  );
  assert.ok(button);
  const press = async (observation: Observation) => {
    const target = observation.elements.find(
      (element) => element.identifier === "batch.increment",
    );
    assert.ok(target);
    const started = performance.now();
    const reply = await call({
      method: "press",
      observationId: observation.observationId,
      elementId: target.id,
    });
    timings.push(performance.now() - started);
    return reply;
  };
  assert.equal((await press(first)).ok, true);
  await until(
    fixtureState,
    (state) => state.count === 1,
    "first actual native press",
  );
  const blockedAuthority = await getObservation();
  await writePolicy(
    `<dict><key>blockedApps</key><array><dict><key>key</key><string>${bundle}</string></dict></array></dict>`,
  );
  await until(
    policy,
    (reply) => reply.error?.code === "consent_denied",
    "external app block refreshed while active",
  );
  const blockedDesktop = await desktopRead();
  assert.equal(blockedDesktop.ok, false, JSON.stringify(blockedDesktop));
  assert.equal(
    blockedDesktop.error?.code,
    "consent_denied",
    JSON.stringify(blockedDesktop),
  );
  assert.equal(
    blockedDesktop.data,
    undefined,
    "blocked desktop read exposed data",
  );
  const denied = await press(blockedAuthority);
  assert.equal(denied.error?.code, "consent_denied");
  await Bun.sleep(150);
  assert.equal(
    (await fixtureState()).count,
    1,
    "A blocked native action reached the fixture",
  );
  await writePolicy("<dict/>");
  await until(policy, (reply) => reply.ok, "live app block removal refreshed");
  assert.equal(
    (await press(blockedAuthority)).ok,
    true,
    "Refusal consumed otherwise-valid observation authority",
  );
  await until(
    fixtureState,
    (state) => state.count === 2,
    "restored native press",
  );
  const malformedAuthority = await getObservation();
  await writePolicy("<string>malformed-policy</string>");
  await until(
    policy,
    (reply) => reply.error?.code === "policy_unavailable",
    "malformed settings refused",
  );
  const malformedDesktop = await desktopRead();
  assert.equal(malformedDesktop.ok, false, JSON.stringify(malformedDesktop));
  assert.equal(
    malformedDesktop.error?.code,
    "policy_unavailable",
    JSON.stringify(malformedDesktop),
  );
  assert.equal(
    malformedDesktop.data,
    undefined,
    "malformed desktop policy exposed data",
  );
  const malformed = await press(malformedAuthority);
  assert.equal(malformed.error?.code, "policy_unavailable");
  assert.equal(
    (await observe()).data,
    undefined,
    "Malformed policy returned AX content",
  );
  await Bun.sleep(150);
  assert.equal((await fixtureState()).count, 2);
  await writePolicy(
    "<dict><key>blockedSites</key><array><string>example.invalid/private</string></array></dict>",
  );
  const site = await until(
    policy,
    (reply) => reply.ok,
    "valid site policy recovery",
  );
  assert.deepEqual(
    payload<{ blockedSites: string[] }>(site, "browser_policy").blockedSites,
    ["example.invalid/private"],
  );
  await writePolicy(
    "<dict><key>blockedSites</key><array><integer>7</integer></array></dict>",
  );
  await until(
    policy,
    (reply) => reply.error?.code === "policy_unavailable",
    "malformed site entry did not default allow",
  );
  await writePolicy("<dict><key>blockFinance</key><true/></dict>");
  await until(
    policy,
    (reply) => reply.error?.code === "consent_denied",
    "real bundle category policy warmed",
  );
  const categorized = await status();
  assert.ok(
    categorized.categoryReads > idle.categoryReads,
    "Finance fallback never read actual bundle metadata",
  );
  await writePolicy("<dict/>");
  await until(policy, (reply) => reply.ok, "category policy disabled");
  assert.equal((await press(await getObservation())).ok, true);
  await until(
    fixtureState,
    (state) => state.count === 3,
    "final unblocked native press",
  );
  await call({ method: "turn_ended", session_id: session });
  const parked = await until(
    status,
    (state) =>
      state.parked && state.activeConsumers === 0 && state.activePins === 0,
    "ended policy consumer parked",
  );
  await Bun.sleep(1300);
  const finalIdle = await status();
  assert.equal(finalIdle.preferenceReads, parked.preferenceReads);
  assert.equal(finalIdle.categoryReads, parked.categoryReads);
  assert.equal(finalIdle.workerWakeups, parked.workerWakeups);
  await writeFile(
    resolve(artifact, "idle-and-latency.json"),
    JSON.stringify(
      {
        baseline,
        idle,
        categorized,
        parked,
        finalIdle,
        nativePressWallMs: timings,
        note: "Wall times include actual AX action/successor work; no hardware latency benchmark claim",
      },
      null,
      2,
    ),
  );
  assertUserFocusKept(originalFocus, "Native policy cache");
  outcome = "passed";
} finally {
  if (enrolled && existsSync(socket)) {
    try {
      const disconnected = await call({ method: "session_disconnected" });
      assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    } catch (error) {
      outcome = "failed";
      process.exitCode = 1;
      receipts.push({ cleanupError: String(error) });
    }
  }
  await writeFile(stop, "stop\n").catch(() => {});
  const deadline = performance.now() + 8000;
  while (
    engine.exitCode === null &&
    engine.signalCode === null &&
    performance.now() < deadline
  )
    await Bun.sleep(25);
  if (engine.exitCode === null && engine.signalCode === null) {
    outcome = "failed";
    process.exitCode = 1;
    engine.kill("SIGTERM");
    const terminateDeadline = performance.now() + 3000;
    while (
      engine.exitCode === null &&
      engine.signalCode === null &&
      performance.now() < terminateDeadline
    )
      await Bun.sleep(25);
    if (engine.exitCode === null && engine.signalCode === null)
      engine.kill("SIGKILL");
  }
  for (const fixture of fixtures) fixture.process.kill();
  await Promise.all(fixtures.map((fixture) => fixture.process.exited));
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
  } catch {
    /* Isolated domain may not exist after early failure. */
  }
  await writeFile(resolve(privateDirectory, "engine.log"), stderr);
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        build: rustBuildManifest(productAppPath(root)),
        receipts: receipts.length,
        timings,
        repeat: "bun run vm run 27 rust-policy-cache",
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify({ outcome, artifact }));
