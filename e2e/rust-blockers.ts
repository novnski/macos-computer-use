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
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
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
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Blockers Fixture</string><key>CFBundleExecutable</key><string>rust-blockers-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = { pid: number; active: boolean; sheetVisible: boolean };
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
};
type Observation = {
  observationId: string;
  elements: Element[];
  blockers?: Blocker[];
};

const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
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
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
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
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "Rust blocker observation");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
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
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust blockers passed: ${artifact}`);
