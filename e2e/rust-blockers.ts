// Rust target-owned blocker E2E: includeBlockers is explicit, read-only and privacy bounded.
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
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-blockers-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureDirectory = resolve(artifact, "Rust Blockers Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-blockers-fixture",
);
const fixtureState = resolve(privateDirectory, "fixture.json");
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-blockers";
const protectedDirectory = resolve(artifact, "Protected Blocker Fixture.app");
const protectedBinary = resolve(
  protectedDirectory,
  "Contents/MacOS/protected-blocker-fixture",
);
const protectedState = resolve(privateDirectory, "protected.json");
const protectedBundle =
  "dev.novnski.macos-computer-use.fixture.rust-protected-blocker";
const foreignDirectory = resolve(artifact, "Foreign Modal Fixture.app");
const foreignBinary = resolve(
  foreignDirectory,
  "Contents/MacOS/foreign-modal-fixture",
);
const foreignState = resolve(privateDirectory, "foreign.json");
const foreignBundle =
  "dev.novnski.macos-computer-use.fixture.rust-foreign-modal";
const settingsDirectory = resolve(artifact, "Settings Blocker Fixture.app");
const settingsBinary = resolve(
  settingsDirectory,
  "Contents/MacOS/settings-blocker-fixture",
);
const settingsState = resolve(privateDirectory, "settings.json");
const settingsBundle =
  "dev.novnski.macos-computer-use.fixture.rust-settings-blocker";
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(protectedDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(foreignDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(settingsDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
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
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustSettingsBlockerFixture.swift",
    "-o",
    settingsBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustForeignModalFixture.swift",
    "-o",
    foreignBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustProtectedBlockerFixture.swift",
    "-o",
    protectedBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Blockers Fixture</string><key>CFBundleExecutable</key><string>rust-blockers-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);
await writeFile(
  resolve(protectedDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${protectedBundle}</string><key>CFBundleName</key><string>Protected Blocker Fixture</string><key>CFBundleExecutable</key><string>protected-blocker-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(protectedDirectory);
await writeFile(
  resolve(foreignDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${foreignBundle}</string><key>CFBundleName</key><string>Foreign Modal Fixture</string><key>CFBundleExecutable</key><string>foreign-modal-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(foreignDirectory);
await writeFile(
  resolve(settingsDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${settingsBundle}</string><key>CFBundleName</key><string>Settings Blocker Fixture</string><key>CFBundleExecutable</key><string>settings-blocker-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(settingsDirectory);

type FixtureState = {
  pid: number;
  active: boolean;
  sheetVisible: boolean;
  windowIds?: number[];
  windowNames?: string[];
};
type Element = {
  elementId: string;
  role: string;
  title: string;
  secure: boolean;
  modal?: boolean;
};
type Blocker = {
  kind: string;
  scope: string;
  ownerBundleId: string;
  ownerPid: number;
  ownerName: string;
  windowId: number | null;
  parentWindowId?: number;
  title: string;
  message: string;
  buttons: string[];
  buttonElementIds?: string[];
  blocksTarget: boolean;
  agentMayDismiss: boolean;
  protected: boolean;
  reason: string;
  style?: string;
  hasSecureField?: boolean;
  readable?: boolean;
};
type Observation = {
  observationId: string;
  elements: Element[];
  blockers?: Blocker[];
  blockerScan?: {
    windowRows: number;
    eligibleRows: number;
    protectedProcesses: number;
    foreignProcesses: number;
    foreignModalBlockers: number;
    timedOutReads: number;
    settingsProcesses?: number;
    settingsSheets?: number;
    settingsFilePanelsSkipped?: number;
    blockers: number;
  };
};

const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const readProtectedState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(protectedState, "utf8"));
const readForeignState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(foreignState, "utf8"));
async function onScreenWindowState(
  read: () => Promise<FixtureState>,
): Promise<FixtureState> {
  const deadline = Date.now() + 3_000;
  let state = await read();
  while ((state.windowIds?.length ?? 0) === 0 && Date.now() < deadline) {
    await Bun.sleep(25);
    state = await read();
  }
  return state;
}
const dataOf = (result: { structuredContent?: unknown }) => {
  const output = result.structuredContent as
    | { ok?: boolean; data?: Observation }
    | undefined;
  assert.equal(output?.ok, true);
  assert.ok(output?.data);
  return output.data;
};

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let protectedFixture: BackgroundApp | undefined;
let foreignFixture: BackgroundApp | undefined;
let settingsFixture: BackgroundApp | undefined;
let stderr = "";
const client = new Client({ name: "rust-blockers-e2e", version: "1" });
let defaultObservation: Observation | undefined;
let blockerObservation: Observation | undefined;
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  protectedFixture = await launchInBackground(
    protectedDirectory,
    [protectedState],
    async () =>
      existsSync(protectedState)
        ? (JSON.parse(await readFile(protectedState, "utf8")) as FixtureState)
            .pid
        : undefined,
  );
  foreignFixture = await launchInBackground(
    foreignDirectory,
    [foreignState],
    async () =>
      existsSync(foreignState)
        ? (JSON.parse(await readFile(foreignState, "utf8")) as FixtureState).pid
        : undefined,
  );
  settingsFixture = await launchInBackground(
    settingsDirectory,
    [settingsState],
    async () =>
      existsSync(settingsState)
        ? (JSON.parse(await readFile(settingsState, "utf8")) as FixtureState)
            .pid
        : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS: protectedBundle,
      MACOS_COMPUTER_USE_EXTRA_SETTINGS_BUNDLE_IDS: settingsBundle,
      MACOS_COMPUTER_USE_RUN_ID: "rust-blockers-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-blockers",
      MACOS_COMPUTER_USE_TASK_ID: "target-owned-sheet",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observeTool = (await client.listTools()).tools.find(
    (tool) => tool.name === "mcu_rust_observe",
  );
  const observeSchema = JSON.stringify(observeTool?.inputSchema ?? {});
  assert.ok(observeSchema.includes("includeBlockers"));
  assert.ok(!observeSchema.includes("include_blockers"));
  const protectedFixtureState = await onScreenWindowState(readProtectedState);
  assert.ok(
    (protectedFixtureState.windowIds?.length ?? 0) > 0,
    JSON.stringify(protectedFixtureState),
  );
  const foreignFixtureState = await onScreenWindowState(readForeignState);
  assert.ok(
    (foreignFixtureState.windowIds?.length ?? 0) > 0,
    JSON.stringify(foreignFixtureState),
  );
  const protectedRead = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: protectedBundle, limit: 20, max_depth: 4 },
    },
    { timeout: 30_000 },
  );
  const protectedReadText =
    protectedRead.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(protectedRead.isError, true, protectedReadText);
  assert.match(protectedReadText, /security_dialog_protected/);

  const ordinary = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 200, max_depth: 16 },
    },
    { timeout: 30_000 },
  );
  const ordinaryText =
    ordinary.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(ordinary.isError, false, ordinaryText);
  defaultObservation = dataOf(ordinary);
  assert.equal(defaultObservation.blockers, undefined);
  assert.ok(
    defaultObservation.elements.every((element) => element.modal === undefined),
    "ordinary observations perform no AXModal presentation read",
  );
  assert.ok(!ordinaryText.includes("Blocking UI"));

  const included = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: {
        app: bundleId,
        limit: 200,
        max_depth: 16,
        includeBlockers: true,
      },
    },
    { timeout: 30_000 },
  );
  const includedText =
    included.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(included.isError, false, includedText);
  blockerObservation = dataOf(included);
  const blocker = blockerObservation.blockers?.find(
    (candidate) => candidate.kind === "app_sheet",
  );
  assert.ok(blocker, JSON.stringify(blockerObservation.blockers));
  assert.equal(blocker.scope, "window");
  assert.equal(blocker.ownerBundleId, bundleId);
  assert.equal(blocker.ownerPid, fixture.pid);
  assert.equal(blocker.ownerName, "Rust Blockers Fixture");
  assert.equal(blocker.blocksTarget, true);
  assert.equal(blocker.agentMayDismiss, true);
  assert.equal(blocker.protected, false);
  assert.equal(blocker.reason, "sheet_on_window");
  assert.equal(blocker.style, "alert");
  assert.equal(blocker.hasSecureField, true);
  assert.ok(blocker.title.includes("Review before continuing"));
  assert.ok(blocker.message.includes("ordinary app action needs confirmation"));
  assert.deepEqual(new Set(blocker.buttons), new Set(["Continue", "Cancel"]));
  assert.equal(blocker.buttonElementIds?.length, 2);
  const elements = new Map(
    blockerObservation.elements.map((element) => [element.elementId, element]),
  );
  for (const id of blocker.buttonElementIds ?? []) {
    assert.equal(elements.get(id)?.role, "AXButton");
  }
  assert.ok(Number.isInteger(blocker.parentWindowId));
  assert.ok(!includedText.includes("blocker-secret-7319"));
  assert.ok(
    !JSON.stringify(blockerObservation).includes("blocker-secret-7319"),
  );
  assert.ok(includedText.includes("Blocking UI for Rust Blockers Fixture"));
  const protectedBlocker = blockerObservation.blockers?.find(
    (candidate) => candidate.ownerBundleId === protectedBundle,
  );
  assert.ok(
    protectedBlocker,
    JSON.stringify({
      blockers: blockerObservation.blockers,
      scan: blockerObservation.blockerScan,
    }),
  );
  assert.equal(protectedBlocker.kind, "system_security");
  assert.equal(protectedBlocker.scope, "system");
  assert.equal(protectedBlocker.ownerPid, protectedFixture.pid);
  assert.equal(protectedBlocker.protected, true);
  assert.equal(protectedBlocker.agentMayDismiss, false);
  assert.equal(protectedBlocker.blocksTarget, true);
  assert.equal(protectedBlocker.reason, "covers_target_window");
  assert.equal(protectedBlocker.title, "Protected test stand-in");
  assert.equal(protectedBlocker.message, "");
  assert.equal(protectedBlocker.readable, false);
  assert.deepEqual(protectedBlocker.buttons, []);
  assert.deepEqual(protectedBlocker.buttonElementIds ?? [], []);
  const foreignBlocker = blockerObservation.blockers?.find(
    (candidate) => candidate.ownerBundleId === foreignBundle,
  );
  assert.ok(foreignBlocker, JSON.stringify(blockerObservation.blockers));
  assert.equal(foreignBlocker.kind, "other_process_modal");
  assert.equal(foreignBlocker.scope, "visual");
  assert.equal(foreignBlocker.ownerPid, foreignFixture.pid);
  assert.equal(foreignBlocker.protected, false);
  assert.equal(foreignBlocker.agentMayDismiss, true);
  assert.equal(foreignBlocker.blocksTarget, false);
  assert.equal(foreignBlocker.reason, "occludes_target_window");
  assert.ok(foreignBlocker.message.includes("Foreign modal message"));
  assert.deepEqual(foreignBlocker.buttons, ["Dismiss"]);
  assert.ok(!foreignBlocker.message.includes("foreign-modal-secret-2841"));
  assert.equal(foreignBlocker.readable, true);
  assert.ok(
    !blockerObservation.blockers?.some(
      (candidate) =>
        candidate.ownerBundleId === "com.apple.notificationcenterui",
    ),
  );
  assert.equal(blockerObservation.blockerScan?.foreignModalBlockers, 1);
  assert.equal(blockerObservation.blockerScan?.timedOutReads, 0);
  const settingsBlockers = blockerObservation.blockers?.filter(
    (candidate) => candidate.ownerBundleId === settingsBundle,
  );
  assert.equal(settingsBlockers?.length, 1, JSON.stringify(settingsBlockers));
  const settingsBlocker = settingsBlockers?.[0];
  assert.equal(settingsBlocker?.kind, "system_permission");
  assert.equal(settingsBlocker?.scope, "system");
  assert.equal(settingsBlocker?.ownerPid, settingsFixture.pid);
  assert.equal(settingsBlocker?.protected, true);
  assert.equal(settingsBlocker?.agentMayDismiss, false);
  assert.equal(settingsBlocker?.blocksTarget, true);
  assert.equal(settingsBlocker?.reason, "covers_target_window");
  assert.ok(
    `${settingsBlocker?.title}\n${settingsBlocker?.message}`.includes(
      "Quit & Reopen",
    ),
  );
  assert.deepEqual(
    new Set(settingsBlocker?.buttons),
    new Set(["Quit & Reopen", "Cancel"]),
  );
  assert.ok(
    !JSON.stringify(blockerObservation).includes("settings-file-secret-6327"),
  );
  assert.equal(blockerObservation.blockerScan?.settingsProcesses, 1);
  assert.equal(blockerObservation.blockerScan?.settingsSheets, 1);
  assert.equal(blockerObservation.blockerScan?.settingsFilePanelsSkipped, 1);
  assert.equal((await readState()).active, false);
  assert.equal(
    (JSON.parse(await readFile(protectedState, "utf8")) as FixtureState).active,
    false,
  );
  assert.equal(
    (JSON.parse(await readFile(settingsState, "utf8")) as FixtureState).active,
    false,
  );
  assert.equal(
    (JSON.parse(await readFile(foreignState, "utf8")) as FixtureState).active,
    false,
  );
  assertUserFocusKept(userFront, "Rust blocker observation");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  protectedFixture?.kill();
  foreignFixture?.kill();
  settingsFixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  await Promise.race([
    settingsFixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  await Promise.race([
    foreignFixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  await Promise.race([
    protectedFixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      defaultObservation,
      blockerObservation,
      fixtureState: existsSync(fixtureState) ? await readState() : undefined,
      protectedState: existsSync(protectedState)
        ? JSON.parse(await readFile(protectedState, "utf8"))
        : undefined,
      foreignState: existsSync(foreignState)
        ? JSON.parse(await readFile(foreignState, "utf8"))
        : undefined,
      settingsState: existsSync(settingsState)
        ? JSON.parse(await readFile(settingsState, "utf8"))
        : undefined,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust blockers passed: ${artifact}`);
