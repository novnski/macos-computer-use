import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { fixtureCleanup } from "./rust-system-lifecycle-cleanup.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";

export type Bounds = { X: number; Y: number; Width: number; Height: number };
export type Window = {
  id: string;
  windowId: number | null;
  title: string;
  bounds: Bounds;
  movable: boolean;
  resizable: boolean;
  raisable: boolean;
  actionable: boolean;
  match?: string;
};
export type Snapshot = {
  observationId: string | null;
  app: { pid: number; active: boolean } | null;
  windows: Window[];
  truncated: boolean;
  displays: { displayId: number; bounds: Bounds }[];
  unsupported: string[];
};
export type Reply = {
  ok: boolean;
  data?: { method: string; data: unknown };
  error?: { code: string; outcome: string; message: string };
};
export type Fixture = {
  pid: number;
  instance: string;
  active: boolean;
  quitRequests: number;
  deferQuit: boolean;
  pendingQuitRequest: number | null;
  deferredQuitReplies: number;
  lastCancelledQuitRequest: number;
  reopenRequests: number;
  menuInvocations: number;
  command: string;
  windows: {
    title: string;
    windowId?: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
};

export const expectedSystemScenarios = 24;

export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 8_000,
): Promise<T> {
  assert(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!test(value) && Date.now() < deadline) {
    await Bun.sleep(25);
    value = await read();
  }
  assert(test(value), label);
  return value;
}

export async function setup(
  options: { suite?: string; expected?: number; bundleId?: string } = {},
) {
  const suite = options.suite ?? "rust-system-lifecycle";
  if (
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim() !== "1"
  ) {
    throw new Error(
      "rust-system-lifecycle runs only in a verified VM via scripts/vm-e2e.ts",
    );
  }
  const root = resolve(import.meta.dir, "..");
  const artifact = resolve(root, `artifacts/${suite}-${Date.now()}`);
  const privateDirectory = resolve(artifact, "private");
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  let cleanup: Awaited<ReturnType<typeof fixtureCleanup>> | undefined;
  try {
    cleanup = await fixtureCleanup(root, artifact);
    return await setupInVM(
      root,
      artifact,
      privateDirectory,
      cleanup,
      options.bundleId,
    );
  } catch (error) {
    let cleanupFailure: unknown;
    try {
      // LaunchServices may have started the probe before returning an error.
      // Recover only this run's preflighted executable scope, even without its receipt.
      await cleanup?.run("setup-failure", artifact);
    } catch (failure) {
      cleanupFailure = failure;
    }
    await writeFile(
      resolve(artifact, "summary.json"),
      JSON.stringify(
        {
          suite,
          phase: "setup",
          ok: false,
          count: 0,
          expected: options.expected ?? expectedSystemScenarios,
          error: String(error),
          cleanupError:
            cleanupFailure === undefined ? null : String(cleanupFailure),
          cleanupEvidence: "private/fixture-cleanup.json",
          causes:
            error instanceof AggregateError ? error.errors.map(String) : [],
        },
        null,
        2,
      ),
    );
    throw error;
  }
}

async function setupInVM(
  root: string,
  artifact: string,
  privateDirectory: string,
  fixture: Awaited<ReturnType<typeof fixtureCleanup>>,
  bundleIdOverride?: string,
) {
  const bundlePath = resolve(artifact, "Rust System Lifecycle Fixture.app");
  const binary = resolve(
    bundlePath,
    "Contents/MacOS/rust-system-lifecycle-fixture",
  );
  const fixturePath = resolve(privateDirectory, "fixture.json");
  const socket = socketPath("engine.sock");
  const ready = resolve(privateDirectory, "ready");
  const stop = resolve(privateDirectory, "stop");
  const operator = resolve(privateDirectory, "operator.json");
  const trace = resolve(privateDirectory, "trace.jsonl");
  const settingsDomain = `dev.novnski.macos-computer-use.lifecycle.${process.pid}.${Date.now()}`;
  const bundleId =
    bundleIdOverride ??
    "dev.novnski.macos-computer-use.fixture.rust-system-lifecycle";
  await mkdir(resolve(bundlePath, "Contents/MacOS"), { recursive: true });
  await mkdir(resolve(bundlePath, "Contents/Resources"), { recursive: true });
  await writeFile(
    resolve(bundlePath, "Contents/Resources/state-path.txt"),
    fixturePath,
  );
  await writeFile(
    resolve(bundlePath, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust System Lifecycle Fixture</string><key>CFBundleExecutable</key><string>rust-system-lifecycle-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/RustSystemLifecycleFixture.swift",
      "-o",
      binary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  signForTests(bundlePath);
  await fixture.probe(bundlePath, fixturePath);
  const injector = resolve(privateDirectory, "external-input");
  execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
    cwd: root,
    stdio: "inherit",
  });
  signForTests(injector);
  const host = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operator,
        MACOS_COMPUTER_USE_TRACE_FILE: trace,
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: settingsDomain,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let hostErrors = "";
  let hostFailure: Error | undefined;
  host.on("error", (error) => {
    hostFailure = error;
  });
  host.stderr.on("data", (chunk) => {
    hostErrors = `${hostErrors}${chunk}`.slice(-4000);
  });
  const hostExited = () =>
    hostFailure !== undefined ||
    host.exitCode !== null ||
    host.signalCode !== null;
  async function stopHost() {
    if (hostFailure) throw hostFailure;
    if (!hostExited()) {
      await writeFile(stop, "stop\n");
      try {
        await eventually(
          async () => hostExited(),
          Boolean,
          `engine stopped: ${hostErrors}`,
        );
      } catch (error) {
        // The directly spawned child remains our identity until its exit is observed. Its
        // detached group contains only suite-owned descendants; never signal an app by name.
        if (!hostExited() && host.pid) process.kill(-host.pid, "SIGKILL");
        await eventually(
          async () => hostExited(),
          Boolean,
          "owned engine group reaped",
        );
        throw error;
      }
    }
    assert.equal(host.exitCode, 0, `engine exit: ${hostErrors}`);
    const remaining = execFileSync("/bin/ps", ["-axo", "pid=,pgid="], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((row) => row.trim().split(/\s+/).map(Number))
      .filter(([, group]) => group === host.pid)
      .map(([pid]) => pid);
    assert.deepEqual(
      remaining,
      [],
      "no owned engine process-group descendants remain",
    );
  }
  try {
    await eventually(
      async () => {
        assert(!hostExited(), `engine exited before readiness: ${hostErrors}`);
        return existsSync(socket) && existsSync(ready);
      },
      Boolean,
      "engine host ready",
    );
  } catch (error) {
    try {
      await stopHost();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "engine setup and cleanup failed",
      );
    }
    throw error;
  }
  const receipts: {
    id: string;
    request: Record<string, unknown>;
    session: string;
    timeoutMs: number;
    requestedAt: string;
    cancelledAt: string | null;
    observedAt: string;
    reply?: Reply;
    error?: string;
  }[] = [];
  async function call(
    request: Record<string, unknown>,
    session = "system-a",
    timeout = 10_000,
    cancelAfter?: () => Promise<void>,
  ): Promise<Reply> {
    const id = randomUUID();
    const requestedAt = new Date().toISOString();
    let cancelledAt: string | null = null;
    const reply = await new Promise<Reply>((done, reject) => {
      const connection = createConnection(socket);
      let response = "";
      const timer = setTimeout(() => {
        connection.destroy();
        reject(new Error("bounded engine call timed out"));
      }, timeout + 2_000);
      connection.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      connection.on("connect", () => {
        connection.write(
          `${JSON.stringify({ op: "call", id, trace: { traceId: randomUUID(), spanId: randomUUID() }, timeout_ms: timeout, session_id: session, request })}\n`,
        );
        if (cancelAfter) {
          void cancelAfter()
            .then(
              () =>
                new Promise<void>((resolveCancel, rejectCancel) => {
                  const cancellation = createConnection(socket);
                  cancellation.setTimeout(2000, () =>
                    cancellation.destroy(new Error("cancel timed out")),
                  );
                  cancellation.on("error", rejectCancel);
                  cancellation.on("connect", () => {
                    cancelledAt = new Date().toISOString();
                    cancellation.end(
                      `${JSON.stringify({ op: "cancel", id })}\n`,
                    );
                  });
                  cancellation.on("close", () => resolveCancel());
                }),
            )
            .catch((error) => {
              clearTimeout(timer);
              connection.destroy();
              reject(error);
            });
        }
      });
      connection.on("data", (chunk) => {
        response += String(chunk);
        if (response.length > 2_000_000) {
          clearTimeout(timer);
          connection.destroy();
          reject(new Error("engine reply exceeded E2E bound"));
          return;
        }
        const newline = response.indexOf("\n");
        if (newline >= 0) {
          clearTimeout(timer);
          connection.end();
          try {
            done(JSON.parse(response.slice(0, newline)));
          } catch (error) {
            reject(error);
          }
        }
      });
    }).catch((error: unknown) => {
      receipts.push({
        id,
        request,
        session,
        timeoutMs: timeout,
        requestedAt,
        cancelledAt,
        observedAt: new Date().toISOString(),
        error: String(error),
      });
      throw error;
    });
    receipts.push({
      id,
      request,
      session,
      timeoutMs: timeout,
      requestedAt,
      cancelledAt,
      observedAt: new Date().toISOString(),
      reply,
    });
    return reply;
  }
  const readFixture = async (): Promise<Fixture> => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      try {
        return JSON.parse(await readFile(fixturePath, "utf8")) as Fixture;
      } catch (error) {
        // Launch acknowledgement may precede the fixture's first atomic state write.
        // Retry only the missing readback file, never an input or a malformed state.
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          ) ||
          Date.now() >= deadline
        )
          throw error;
        await Bun.sleep(25);
      }
    }
  };
  const deferredQuitCommands: Record<string, unknown>[] = [];
  async function command(value: string) {
    const before = value === "cancel-quit" ? await readFixture() : undefined;
    await writeFile(`${fixturePath}.cmd`, value);
    const applied = await eventually(
      readFixture,
      (state) => state.command === value && !existsSync(`${fixturePath}.cmd`),
      `fixture applied ${value}`,
    );
    if (before) {
      deferredQuitCommands.push({ before, applied });
      await writeFile(
        resolve(privateDirectory, "deferred-quit-commands.json"),
        JSON.stringify(deferredQuitCommands, null, 2),
      );
      assert.equal(applied.deferQuit, false);
      assert.equal(applied.pendingQuitRequest, null);
      assert.equal(
        applied.quitRequests,
        before.quitRequests,
        "cancel command never reissues quit",
      );
      assert.equal(
        applied.deferredQuitReplies,
        before.deferredQuitReplies + Number(before.pendingQuitRequest !== null),
        "cancel command replies only to an existing native deferral",
      );
    }
    return applied;
  }
  async function operatorCommand(value: Record<string, unknown>) {
    await writeFile(operator, JSON.stringify(value));
    await eventually(
      async () => !existsSync(operator),
      Boolean,
      "operator command consumed",
    );
  }
  async function close() {
    const errors: unknown[] = [];
    try {
      // Quiesce the launch producer before discovering even an unassigned fixture PID.
      try {
        await stopHost();
      } catch (error) {
        errors.push(error);
      }
      try {
        await fixture.run("close-current-run");
      } catch (error) {
        errors.push(error);
      }
    } finally {
      await writeFile(
        resolve(privateDirectory, "receipts.json"),
        JSON.stringify(receipts, null, 2),
      );
    }
    if (errors.length)
      throw new AggregateError(errors, "lifecycle cleanup failed");
  }
  return {
    root,
    artifact,
    privateDirectory,
    socket,
    bundlePath,
    bundleId,
    binary,
    fixturePath,
    trace,
    settingsDomain,
    injector,
    call,
    readFixture,
    command,
    operatorCommand,
    close,
  };
}

export function data<T>(reply: Reply): T {
  assert(reply.ok, JSON.stringify(reply.error));
  return reply.data?.data as T;
}
export function refused(reply: Reply, code: string) {
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, code);
}

// Uses the same VM-native harness and shipped socket decoder as every lifecycle action.
export function actionWireProbe(lab: Awaited<ReturnType<typeof setup>>) {
  const accepted = new Set<string>();
  const rejected: Record<string, unknown>[] = [];
  const native: Record<string, unknown> = {};
  const act = async (
    observationId: string | null,
    action: string,
    rest: Record<string, unknown> = {},
    session = "system-a",
  ) => {
    const reply = await lab.call(
      { method: "system_action", observationId, action, ...rest },
      session,
    );
    if (reply.ok) accepted.add(action);
    return reply;
  };
  const rejectExtra = async (
    observationId: string | null,
    action: string,
    required: Record<string, unknown>,
    extra: Record<string, unknown>,
  ) => {
    const reply = await act(observationId, action, { ...required, ...extra });
    rejected.push({ action, required, extra, reply });
    refused(reply, "invalid_engine_frame");
  };
  return {
    act,
    rejectExtra,
    async rejectWindowExtras(snapshot: Snapshot, window: Window) {
      const before = await lab.readFixture();
      native.before = before;
      for (const [action, required, extra] of [
        ["activate", {}, { windowId: window.id }],
        ["quit", {}, { force: true }],
        ["raise", { windowId: window.id }, { x: window.bounds.X }],
        [
          "move",
          { windowId: window.id, x: window.bounds.X, y: window.bounds.Y },
          { width: window.bounds.Width },
        ],
        [
          "resize",
          {
            windowId: window.id,
            width: window.bounds.Width,
            height: window.bounds.Height,
          },
          { x: window.bounds.X },
        ],
      ] as const) {
        await rejectExtra(snapshot.observationId, action, required, extra);
        await rejectExtra(snapshot.observationId, action, required, {
          documentPath: "/tmp/never-open.txt",
        });
      }
      const after = await lab.readFixture();
      native.after = after;
      assert.deepEqual(
        after,
        before,
        "invalid wire fields dispatch no native mutation",
      );
      assert(
        data<{ requiresObservation: boolean }>(
          await act(snapshot.observationId, "raise", { windowId: window.id }),
        ).requiresObservation,
        "rejected frames preserve the same native authority",
      );
    },
    assertAllVariants() {
      assert.deepEqual(
        [...accepted].sort(),
        ["activate", "move", "quit", "raise", "resize", "start"],
        "all six valid flat action variants reached native fixture scenarios",
      );
    },
    persist() {
      return writeFile(
        resolve(lab.privateDirectory, "action-wire.json"),
        JSON.stringify(
          { accepted: [...accepted].sort(), rejected, native },
          null,
          2,
        ),
      );
    },
  };
}
