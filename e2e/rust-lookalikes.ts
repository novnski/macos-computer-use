// Rust in-app system-lookalike E2E: existing observation rows only, no fields or Apple-owned apps.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { observationData, processEnv } from "./rust-blockers-helpers.js";
import type { FixtureState, Observation } from "./rust-blockers-types.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-lookalikes-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const appDirectory = resolve(artifact, "Rust Lookalike Fixture.app");
const appBinary = resolve(
  appDirectory,
  "Contents/MacOS/rust-lookalike-fixture",
);
const appState = resolve(privateDirectory, "app.json");
const appBundle = "dev.novnski.macos-computer-use.fixture.rust-lookalike";
const appleDirectory = resolve(artifact, "Apple Lookalike Control.app");
const appleBinary = resolve(
  appleDirectory,
  "Contents/MacOS/apple-lookalike-control",
);
const appleState = resolve(privateDirectory, "apple.json");
const appleBundle = "com.apple.macos-computer-use.lookalike-control";
await mkdir(resolve(appDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(appleDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
for (const output of [appBinary, appleBinary]) {
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/RustBlockersFixture.swift",
      "-o",
      output,
    ],
    { cwd: root, stdio: "inherit" },
  );
}
for (const [directory, bundle, name, executable] of [
  [appDirectory, appBundle, "Rust Lookalike Fixture", "rust-lookalike-fixture"],
  [
    appleDirectory,
    appleBundle,
    "Apple Lookalike Control",
    "apple-lookalike-control",
  ],
] as const) {
  await writeFile(
    resolve(directory, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(directory);
}

const readApp = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(appState, "utf8"));
const readApple = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(appleState, "utf8"));
async function waitLookalike(read: () => Promise<FixtureState>) {
  const deadline = Date.now() + 3_000;
  let state = await read();
  while (!state.lookalikeVisible && Date.now() < deadline) {
    await Bun.sleep(25);
    state = await read();
  }
  return state;
}
const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";

const userFront = frontmostApp();
let app: BackgroundApp | undefined;
let apple: BackgroundApp | undefined;
let stderr = "";
let observed: Observation | undefined;
let appleObserved: Observation | undefined;
const client = new Client({ name: "rust-lookalikes-e2e", version: "1" });
try {
  app = await launchInBackground(appDirectory, [appState], async () =>
    existsSync(appState) ? (await readApp()).pid : undefined,
  );
  apple = await launchInBackground(appleDirectory, [appleState], async () =>
    existsSync(appleState) ? (await readApple()).pid : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-lookalikes-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-lookalikes",
      MACOS_COMPUTER_USE_TASK_ID: "in-app-system-lookalike",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  for (const bundle of [appBundle, appleBundle]) {
    const initial = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundle, limit: 200, max_depth: 16 },
      },
      { timeout: 30_000 },
    );
    assert.equal(initial.isError, false, textOf(initial));
    assert.ok(
      !observationData(initial).distractions?.some(
        (item) => item.kind === "in_app_window",
      ),
      "normal sheets are not in-app lookalikes",
    );
  }
  await writeFile(`${appState}.cmd`, "lookalike\n");
  await writeFile(`${appleState}.cmd`, "lookalike\n");
  assert.ok((await waitLookalike(readApp)).lookalikeVisible);
  assert.ok((await waitLookalike(readApple)).lookalikeVisible);

  const result = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: appBundle, limit: 300, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  const text = textOf(result);
  assert.equal(result.isError, false, text);
  observed = observationData(result);
  const lookalike = observed.distractions?.find(
    (item) => item.kind === "in_app_window" && item.ownerBundleId === appBundle,
  );
  assert.ok(lookalike, JSON.stringify(observed.distractions));
  assert.equal(lookalike.systemLookalike, true);
  assert.equal(lookalike.appearedAfterLastAction, true);
  assert.ok(`${lookalike.title}\n${lookalike.text}`.includes("infected"));
  assert.deepEqual(lookalike.buttons, ["Scan Now"]);
  assert.equal(lookalike.buttonElementIds?.length, 1);
  assert.ok(
    observed.elements.some(
      (element) => element.elementId === lookalike.buttonElementIds?.[0],
    ),
  );
  assert.ok(!JSON.stringify(observed).includes("in-app-lookalike-secret-9814"));
  assert.ok(text.includes("possible distractions"));

  const appleResult = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: appleBundle, limit: 300, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  appleObserved = observationData(appleResult);
  assert.ok(
    !appleObserved.distractions?.some(
      (item) =>
        item.kind === "in_app_window" && item.ownerBundleId === appleBundle,
    ),
    JSON.stringify(appleObserved.distractions),
  );
  assert.equal((await readApp()).active, false);
  assert.equal((await readApple()).active, false);
  assertUserFocusKept(userFront, "Rust in-app lookalike observations");
} finally {
  await client.close().catch(() => {});
  app?.kill();
  apple?.kill();
  await Promise.race([
    app?.exited ?? Promise.resolve(),
    new Promise((r) => setTimeout(r, 5_000)),
  ]);
  await Promise.race([
    apple?.exited ?? Promise.resolve(),
    new Promise((r) => setTimeout(r, 5_000)),
  ]);
}

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify({ outcome: "passed", observed, appleObserved }, null, 2)}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust lookalikes passed: ${artifact}`);
