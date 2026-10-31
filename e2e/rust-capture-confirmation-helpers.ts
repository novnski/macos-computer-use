import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { launchInBackground } from "./focus-guard.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

export type Confirmation = {
  prompt: "visible" | "absent" | "indeterminate";
  unresolved: boolean;
  recoveredPending: boolean;
  lastCapture: "not_attempted" | "succeeded" | "declined" | "error";
  observerActive: boolean;
  persistenceAvailable: boolean;
  userChoice: "unverified";
};
export type PermissionStatus = {
  accessibility: boolean;
  screenRecording: boolean;
  passive: boolean;
  screenCapture: Confirmation;
};
export type PromptReceipt = {
  pid: number;
  mode: string;
  visible: boolean;
  active: boolean;
  reads: number;
  actions: number;
  inputEvents: number;
  buttonTitleReads: number;
  secureValueReads: number;
  windowFaults: number;
  groupFaults: number;
  terminalChildrenReads: number;
};
export const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
export async function until(check: () => Promise<boolean>, message: string) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(message);
}
export async function nativeFixture(
  root: string,
  directory: string,
  name: string,
  bundleId: string,
  source: string,
  executable = "fixture",
) {
  const app = resolve(directory, `${name}.app`);
  const binary = resolve(app, "Contents/MacOS", executable);
  const statePath = resolve(directory, `${name}.json`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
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
      binary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(app);
  const process = await launchInBackground(app, [statePath], async () =>
    existsSync(statePath)
      ? (JSON.parse(await readFile(statePath, "utf8")) as { pid: number }).pid
      : undefined,
  );
  return { process, statePath };
}
export async function server(root: string, domain: string, traceFile: string) {
  const client = new Client({
    name: "rust-capture-confirmation-e2e",
    version: "1",
  });
  await client.connect(
    new StdioClientTransport({
      command: resolve(root, "dist/mcu-server"),
      env: migrationProbeEnvironment({
        ...processEnv(),
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
        MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_SUITE: "rust-capture-confirmation",
      }),
    }),
  );
  return client;
}
export async function permissions(client: Client): Promise<PermissionStatus> {
  const result = await client.callTool(
    { name: "mcu_rust_permissions", arguments: {} },
    { timeout: 3_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  assert.equal(
    result.content.some((item) => item.type === "image"),
    false,
  );
  assert.doesNotMatch(text, /PRIVATE_.*_CANARY/);
  const status = JSON.parse(text) as PermissionStatus;
  assert.deepEqual(result.structuredContent, status);
  assert.equal(status.passive, true);
  assert.equal(status.screenCapture.userChoice, "unverified");
  return status;
}
