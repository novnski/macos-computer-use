// Importing starts nothing. Every fixture/engine process is owned by the verified VM lab.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import {
  data,
  eventually,
  type Reply,
} from "./rust-system-lifecycle-helpers.js";
import { signForTests } from "./sign.js";

export type Rect = { x: number; y: number; width: number; height: number };
export type FixtureState = {
  pid: number;
  launchedAt: number;
  executable: string;
  windows: {
    windowId: number;
    frame: Rect;
    screen: number;
    fullScreen: boolean;
  }[];
  invocations: number;
  command: string;
  active: boolean;
};
export type Probe = {
  displays: { id: number; bounds: Rect; vendor: number; model: number }[];
  windows: { id: number; pid: number; layer: number; bounds: Rect }[];
  pointer: { x: number; y: number };
  frontmost: { pid: number };
  inputCounts: number[][];
  displayListComplete: boolean;
  windowListComplete: boolean;
};
export async function desktopLab(suite = "rust-desktop-surfaces") {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM workflow required",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
    "verified VM required",
  );
  const root = resolve(import.meta.dir, "..");
  const artifact = resolve(root, `artifacts/${suite}-${Date.now()}`);
  const privateDirectory = resolve(artifact, "private");
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  const socket = resolve(privateDirectory, "engine.sock");
  const ready = resolve(privateDirectory, "ready");
  const stop = resolve(privateDirectory, "stop");
  const operator = resolve(privateDirectory, "operator.json");
  const statePath = resolve(privateDirectory, "fixture.json");
  const bundle = resolve(artifact, "Rust Desktop Fixture.app");
  const binary = resolve(bundle, "Contents/MacOS/rust-desktop-fixture");
  const bundleId = "dev.novnski.macos-computer-use.fixture.rust-desktop";
  const probeBinary = resolve(privateDirectory, "desktop-probe");
  const receipts: object[] = [];
  await mkdir(resolve(bundle, "Contents/MacOS"), { recursive: true });
  await mkdir(resolve(bundle, "Contents/Resources"), { recursive: true });
  await writeFile(
    resolve(bundle, "Contents/Resources/state-path.txt"),
    statePath,
  );
  await writeFile(
    resolve(bundle, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Desktop Fixture</string><key>CFBundleExecutable</key><string>rust-desktop-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  const probeMain = resolve(privateDirectory, "main.swift");
  await copyFile(resolve(root, "e2e/AgentDeskFixture.swift"), probeMain);
  for (const [sources, output] of [
    [["e2e/RustDesktopFixture.swift"], binary],
    [[probeMain, "e2e/AgentDeskGeometry.swift"], probeBinary],
  ] as const) {
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-framework",
        "AppKit",
        ...sources,
        "-o",
        output,
      ],
      { cwd: root, stdio: "pipe", timeout: 60_000 },
    );
  }
  signForTests(bundle);
  signForTests(probeBinary);
  let host: ReturnType<typeof spawn> | undefined;
  let hostError = "";
  let fixturePid: number | undefined;
  const companions: { pid: number; statePath: string }[] = [];
  const exited = () => host?.exitCode !== null || host?.signalCode !== null;
  async function startHost() {
    await rm(ready, { force: true });
    await rm(stop, { force: true });
    host = spawn(appBinary(root), ["--engine-host"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      // Engine-only startup requires the verified private VM configuration (startup.rs).
      env: privateEngineEnvironment(
        root,
        {
          ...process.env,
          MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
          MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
          MACOS_COMPUTER_USE_READY_FILE: ready,
          MACOS_COMPUTER_USE_STOP_FILE: stop,
          MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operator,
          MACOS_COMPUTER_USE_DESKTOP_STATE_DIR: resolve(
            privateDirectory,
            "desktop-state",
          ),
          MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: resolve(
            privateDirectory,
            "foreground-policy.json",
          ),
          MACOS_COMPUTER_USE_TRACE_FILE: resolve(
            privateDirectory,
            "trace.jsonl",
          ),
          MACOS_COMPUTER_USE_LOG_STDERR: "0",
        },
        "engine-host",
      ),
    });
    host.stderr?.on("data", (chunk) => {
      hostError = `${hostError}${chunk}`.slice(-8000);
    });
    await eventually(
      async () => {
        assert(!exited(), `desktop engine exited: ${hostError}`);
        return existsSync(ready) && existsSync(socket);
      },
      Boolean,
      "desktop engine ready",
    );
  }
  async function stopHost(crash = false) {
    if (!host || exited()) return;
    if (crash) {
      assert(host.pid);
      process.kill(-host.pid, "SIGKILL");
    } else await writeFile(stop, "stop\n");
    await eventually(async () => exited(), Boolean, "desktop engine exited");
    if (!crash) assert.equal(host.exitCode, 0, hostError);
  }
  async function call(
    request: Record<string, unknown>,
    session = "desktop-a",
    wire: { inputWaitMs?: number; traceId?: string } = {},
  ): Promise<Reply> {
    const id = randomUUID();
    const traceId = wire.traceId ?? randomUUID();
    const reply = await new Promise<Reply>((done, reject) => {
      const connection = createConnection(socket);
      let text = "";
      connection.setTimeout(15_000, () =>
        connection.destroy(new Error("desktop call timed out; do not replay")),
      );
      connection.on("error", reject);
      connection.on("connect", () =>
        connection.write(
          `${JSON.stringify({ op: "call", id, trace: { traceId, spanId: randomUUID() }, timeout_ms: 12_000, input_wait_ms: wire.inputWaitMs ?? 0, session_id: session, request })}\n`,
        ),
      );
      connection.on("data", (chunk) => {
        text += String(chunk);
        if (text.length > 12_000_000)
          return connection.destroy(new Error("desktop reply exceeded bound"));
        const newline = text.indexOf("\n");
        if (newline < 0) return;
        connection.end();
        try {
          done(JSON.parse(text.slice(0, newline)) as Reply);
        } catch (error) {
          reject(error);
        }
      });
    });
    receipts.push({
      request,
      session,
      traceId,
      observedAt: new Date().toISOString(),
      reply:
        request.method === "capture" && reply.ok
          ? {
              ...reply,
              data: {
                method: reply.data?.method,
                data: "PNG saved separately",
              },
            }
          : reply,
    });
    return reply;
  }
  const readState = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as FixtureState;
  const probe = (): Probe =>
    JSON.parse(
      execFileSync(probeBinary, ["--probe"], {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 4_000_000,
      }),
    );
  async function launchFixture() {
    execFileSync("/usr/bin/open", ["-g", "-n", bundle]);
    const state = await eventually(
      async () => (existsSync(statePath) ? readState() : undefined),
      (state) => Boolean(state && state.windows.length > 0),
      "desktop fixture window ready",
    );
    assert(state);
    fixturePid = state.pid;
    return state;
  }
  async function retireFixture() {
    const pid = fixturePid;
    assert(pid, "owned fixture is running");
    const state = await readState();
    assert.equal(state.pid, pid);
    assert.equal(state.executable, binary);
    await writeFile(`${statePath}.cmd`, "quit", { flag: "wx", mode: 0o600 });
    await eventually(
      async () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          return true;
        }
      },
      Boolean,
      "owned fixture retired",
    );
    fixturePid = undefined;
    const path = resolve(
      privateDirectory,
      `retired-fixture-${pid}-${Date.now()}.json`,
    );
    await rename(statePath, path);
    return { state, path };
  }
  async function command(value: string) {
    await writeFile(`${statePath}.cmd`, value);
    return eventually(
      readState,
      (state) => state.command === value && !existsSync(`${statePath}.cmd`),
      `fixture applied ${value}`,
    );
  }
  async function launchCompanion() {
    assert.equal(process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND, "1");
    const companionBundle = resolve(artifact, "Rust Desktop Companion.app");
    const companionState = resolve(privateDirectory, "companion.json");
    await cp(bundle, companionBundle, { recursive: true });
    const info = resolve(companionBundle, "Contents/Info.plist");
    await writeFile(
      info,
      (await readFile(info, "utf8")).replace(bundleId, `${bundleId}.companion`),
    );
    await writeFile(
      resolve(companionBundle, "Contents/Resources/state-path.txt"),
      companionState,
    );
    signForTests(companionBundle);
    execFileSync("/usr/bin/open", ["-g", "-n", companionBundle]);
    const readCompanion = async () =>
      JSON.parse(await readFile(companionState, "utf8")) as FixtureState;
    const ready = await eventually(
      async () => (existsSync(companionState) ? readCompanion() : undefined),
      (state) => Boolean(state && state.windows.length > 0),
      "Space companion window ready",
    );
    assert(ready);
    companions.push({ pid: ready.pid, statePath: companionState });
    // macOS 14+ activation is cooperative: a background app's own
    // activate(ignoringOtherApps:) cannot take the foreground. The user-side test process
    // activates the running companion through LaunchServices, as a user would.
    execFileSync("/usr/bin/open", ["-a", companionBundle]);
    await eventually(
      readCompanion,
      (state) => state.active,
      "Space companion deliberately frontmost",
    );
    return ready;
  }
  async function operatorCommand(value: Record<string, unknown>) {
    await writeFile(operator, JSON.stringify(value));
    await eventually(
      async () => !existsSync(operator),
      Boolean,
      "desktop operator command consumed",
    );
  }
  async function close() {
    const failures: unknown[] = [];
    try {
      await stopHost();
    } catch (error) {
      failures.push(error);
      if (host?.pid && !exited()) {
        process.kill(-host.pid, "SIGKILL");
        await eventually(
          async () => exited(),
          Boolean,
          "owned desktop host reaped",
        );
      }
    }
    if (fixturePid) {
      try {
        await command("quit");
      } catch {
        try {
          process.kill(fixturePid, "SIGTERM");
        } catch {}
      }
      await eventually(
        async () => {
          try {
            process.kill(fixturePid as number, 0);
            return false;
          } catch {
            return true;
          }
        },
        Boolean,
        "owned desktop fixture exited",
      );
    }
    for (const companion of companions) {
      await writeFile(`${companion.statePath}.cmd`, "quit");
      await eventually(
        async () => {
          try {
            process.kill(companion.pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        Boolean,
        "owned Space companion exited",
      );
    }
    await writeFile(
      resolve(privateDirectory, "receipts.json"),
      JSON.stringify(receipts, null, 2),
    );
    await writeFile(resolve(privateDirectory, "engine-stderr.txt"), hostError);
    if (failures.length)
      throw new AggregateError(failures, "desktop cleanup failed");
  }
  await startHost();
  return {
    root,
    artifact,
    privateDirectory,
    bundleId,
    probeBinary,
    call,
    readState,
    probe,
    launchFixture,
    retireFixture,
    launchCompanion,
    command,
    operatorCommand,
    startHost,
    stopHost,
    close,
    data,
  };
}
