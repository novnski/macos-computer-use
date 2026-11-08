// Each host generation uses a fresh socket while preserving the real owner journal directory.
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  appBinary,
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { stopChild } from "./rust-type-text-d2-cleanup.js";
import { eventually } from "./rust-type-text-d2-core.js";
import { signForTests } from "./sign.js";

export async function prepareD3Fixture(config: {
  root: string;
  appDir: string;
  binary: string;
  bundleId: string;
  preferenceBinary: string;
  policyPath: string;
}) {
  await mkdir(resolve(config.appDir, "Contents/MacOS"), { recursive: true });
  await writeFile(
    config.policyPath,
    JSON.stringify({ mode: "never", idleSeconds: 30 }) + "\n",
    { mode: 0o600 },
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/RustTypeTextFixture.swift",
      "-o",
      config.binary,
    ],
    { cwd: config.root, stdio: "inherit" },
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/RustTypeTextD3Preferences.swift",
      "-o",
      config.preferenceBinary,
    ],
    { cwd: config.root, stdio: "inherit" },
  );
  signForTests(config.preferenceBinary);
  await writeFile(
    resolve(config.appDir, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${config.bundleId}</string><key>CFBundleName</key><string>Rust Type Text D3 Fixture</string><key>CFBundleExecutable</key><string>rust-type-text-d3-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(config.appDir);
}

export type Runtime = {
  host: ChildProcessWithoutNullStreams;
  client: Client;
  stderr: string[];
};
type Config = {
  root: string;
  socketPath: string;
  readyPath: string;
  stopPath: string;
  policyPath: string;
  traceFile: string;
  ownerProtocolFixture?: string;
};
// Adversarial protocol rows only: the staged bundle clone whose sibling guard is the fixture.
let stagedHost: string | undefined;
export function useStagedHost(binary: string | undefined) {
  stagedHost = binary;
}
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

export async function startD3Runtime(
  config: Config,
  generation: number,
): Promise<Runtime> {
  const currentSocket = config.socketPath + "." + generation;
  const currentReady = config.readyPath + "." + generation;
  const currentStop = config.stopPath + "." + generation;
  const stderr: string[] = [];
  let failed = false;
  const host = spawn(stagedHost ?? appBinary(config.root), ["--engine-host"], {
    cwd: config.root,
    env: privateEngineEnvironment(
      config.root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: currentSocket,
        MACOS_COMPUTER_USE_READY_FILE: currentReady,
        MACOS_COMPUTER_USE_STOP_FILE: currentStop,
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: config.policyPath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MCU_OWNER_PROTOCOL_FIXTURE: config.ownerProtocolFixture ?? "",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  host.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  host.on("error", () => {
    failed = true;
  });
  try {
    await eventually(
      async () => {
        if (failed) throw new Error("Rust D3 host spawn failed");
        return existsSync(currentReady) && existsSync(currentSocket);
      },
      Boolean,
      "Rust D3 host readiness",
      15_000,
    );
    const client = new Client({ name: "rust-type-text-d3-e2e", version: "1" });
    const transport = new StdioClientTransport({
      command: resolve(config.root, "dist/mcu-server"),
      // The mcu_rust_* routes D3 exercises are published only in the explicit probe mode;
      // the private engine socket still keeps every request on the separate engine host.
      env: migrationProbeEnvironment({
        ...processEnv(),
        MACOS_COMPUTER_USE_ENGINE_SOCKET: currentSocket,
        MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "rust-type-text-d3-" + generation,
        MACOS_COMPUTER_USE_TRACE_FILE: config.traceFile,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-type-text-d3-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-type-text-d3",
        MACOS_COMPUTER_USE_TASK_ID: "substitutions-owner",
        MACOS_COMPUTER_USE_EPISODE_ID: "single",
      }),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
    await client.connect(transport);
    return { host, client, stderr };
  } catch (error) {
    if (host.pid !== undefined) await stopChild(host, "failed D3 host setup");
    throw error;
  }
}
