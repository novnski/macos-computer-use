// VM-only public MCP E2E: a native AX value changes only beyond the public 4,000-char prefix.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { verifyFixturePairDiagnostics } from "./perception-fixture-diagnostics.js";
import { verifyTitlebarChurnPair } from "./perception-titlebar-churn.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run via vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/perception-fingerprint-${Date.now()}`,
);
const fixtureApp = resolve(root, "build/Perception Fingerprint Fixture.app");
const binary = resolve(fixtureApp, "Contents/MacOS/fingerprint-fixture");
const statePath = resolve(artifact, "fixture.json");
const bundleId = "dev.novnski.macos-computer-use.fixture.fingerprint";
await mkdir(artifact, { recursive: true });
const focus = frontmostApp();
type FixtureState = {
  pid: number;
  armed: boolean;
  reads: number;
  switches: number;
  prefixLength: number;
  firstSuffix: string;
  currentSuffix: string;
  clicks: number;
};
type Element = { elementId: string; identifier?: string; value?: string };
type Observation = {
  observationId: string;
  elements: Element[];
  windows: { windowId: number }[];
  screenshot?: { pixelWidth: number; pixelHeight: number };
};
type Reply = Awaited<ReturnType<Client["callTool"]>>;
const state = async () =>
  JSON.parse(await readFile(statePath, "utf8")) as FixtureState;
const data = (reply: Reply) =>
  (reply.structuredContent as { data?: Observation } | undefined)?.data;
const error = (reply: Reply) =>
  (
    reply.structuredContent as
      | { error?: { code?: string; message?: string } }
      | undefined
  )?.error;
async function until(check: (value: FixtureState) => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const current = await state();
    if (check(current)) return current;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(current)}`);
    await Bun.sleep(30);
  }
}

let fixture: BackgroundApp | undefined;
let client: Client | undefined;
let outcome = "failed";
let failure: string | undefined;
const evidence: Record<string, unknown> = {};
try {
  await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/PerceptionFingerprintFixture.swift",
      "-o",
      binary,
    ],
    { cwd: root, stdio: "pipe" },
  );
  await writeFile(
    resolve(fixtureApp, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Perception Fingerprint Fixture</string><key>CFBundleExecutable</key><string>fingerprint-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(fixtureApp);
  const worker = await stageTestWorker(root);
  fixture = await launchInBackground(
    fixtureApp,
    [statePath],
    async () => (await state()).pid,
  );
  client = new Client({ name: "perception-fingerprint-e2e", version: "1" });
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", {
        ...process.env,
        MACOS_COMPUTER_USE_APP_PATH: worker,
        MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
        MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
        MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
      }),
      stderr: "pipe",
    }),
  );

  const stable = await client.callTool(
    {
      name: "macos_observe",
      arguments: { app: bundleId, includeScreenshot: true, format: "json" },
    },
    { timeout: 60_000 },
  );
  assert.notEqual(stable.isError, true, JSON.stringify(error(stable)));
  const stableData = data(stable);
  assert.ok(stableData?.observationId);
  const longValue = stableData.elements.find(
    (element) => element.identifier === "fingerprint-long-value",
  );
  const button = stableData.elements.find(
    (element) => element.identifier === "fingerprint-counter",
  );
  assert.ok(longValue && button, "Fixture AX value or button missing");
  const visiblePrefix = longValue.value ?? "";
  assert.equal(visiblePrefix, "q".repeat(4_000));
  const stableImage = stable.content.find((item) => item.type === "image");
  assert.ok(stableImage?.type === "image");
  const png = Buffer.from(stableImage.data, "base64");
  assert.equal(png.readUInt32BE(16), stableData.screenshot?.pixelWidth);
  assert.equal(png.readUInt32BE(20), stableData.screenshot?.pixelHeight);
  await writeFile(resolve(artifact, "stable-pair.png"), png);
  evidence.stablePair = {
    imageBytes: png.length,
    prefixLength: visiblePrefix.length,
  };

  await writeFile(`${statePath}.cmd.tmp`, "arm");
  await rename(`${statePath}.cmd.tmp`, `${statePath}.cmd`);
  await until((value) => value.armed && value.reads === 0, "fixture arm");
  // The screenshot tool requires a coherent pair. macos_observe may legitimately publish a
  // text-only successor after exhausting its retry budget, which is a different contract.
  const changed = await client.callTool(
    {
      name: "macos_screenshot",
      arguments: { app: bundleId },
    },
    { timeout: 60_000 },
  );
  const changedState = await state();
  const changedError = error(changed);
  evidence.changed = {
    state: changedState,
    error: changedError,
    images: changed.content.filter((item) => item.type === "image").length,
  };
  assert.equal(changedState.prefixLength, 4_000);
  assert.equal(changedState.firstSuffix, "A");
  assert.equal(
    changedState.armed,
    true,
    "mutation stays armed through retries",
  );
  assert.equal(changedState.currentSuffix, `revision-${changedState.switches}`);
  assert.ok(changedState.switches >= 2, "every paired read changes the suffix");
  assert.equal(changedState.reads, changedState.switches);
  assert.equal(changed.isError, true);
  assert.equal(changedError?.code, "observation_changed");
  assert.match(changedError?.message ?? "", /value_fingerprint_changed=true/);
  assert.match(changedError?.message ?? "", /element_fields=none/);
  assert.match(changedError?.message ?? "", /window_fields=none/);
  assert.doesNotMatch(JSON.stringify(changedError), /q{64}/);
  assert.equal(
    changed.content.some((item) => item.type === "image"),
    false,
  );

  const stale = await client.callTool({
    name: "macos_click",
    arguments: {
      observationId: stableData.observationId,
      elementId: button.elementId,
    },
  });
  const finalState = await state();
  evidence.stale = { error: error(stale), clicks: finalState.clicks };
  assert.equal(stale.isError, true);
  assert.equal(error(stale)?.code, "stale_observation");
  assert.equal(finalState.clicks, 0);

  await writeFile(`${statePath}.cmd.tmp`, "disarm");
  await rename(`${statePath}.cmd.tmp`, `${statePath}.cmd`);
  await until((value) => !value.armed, "disarm after failed pair");

  // Separate round: a real window mutation gates this already-enrolled session. The same
  // deterministic before/after fingerprint mismatch must not acknowledge an unseen look.
  const beforeGate = await client.callTool({
    name: "macos_observe",
    arguments: { app: bundleId, format: "json" },
  });
  assert.notEqual(beforeGate.isError, true, JSON.stringify(error(beforeGate)));
  const windowId = data(beforeGate)?.windows[0]?.windowId;
  assert(windowId, "fresh look contains the fixture window");
  const raise = await client.callTool({
    name: "macos_window",
    arguments: { app: bundleId, operation: "raise", windowId },
  });
  assert.notEqual(raise.isError, true, JSON.stringify(error(raise)));
  assert.equal(
    (raise.structuredContent as { data?: { dispatched?: boolean } })?.data
      ?.dispatched,
    true,
  );
  const menuArgs = {
    action: "invoke",
    app: bundleId,
    path: ["Actions", "Increment Fingerprint"],
  };
  const blockedBefore = await client.callTool({
    name: "macos_menu",
    arguments: menuArgs,
  });
  assert.equal(blockedBefore.isError, true);
  assert.equal(error(blockedBefore)?.code, "observation_required");
  assert.equal((await state()).clicks, 0);
  await writeFile(`${statePath}.cmd.tmp`, "arm");
  await rename(`${statePath}.cmd.tmp`, `${statePath}.cmd`);
  await until(
    (value) => value.armed && value.reads === 0,
    "second fixture arm",
  );
  const failedPair = await client.callTool(
    {
      name: "macos_screenshot",
      arguments: { app: bundleId },
    },
    { timeout: 60_000 },
  );
  const failedState = await state();
  assert.ok(failedState.armed, "second mutation remains armed through retries");
  assert.ok(
    failedState.switches >= 2,
    "native fixture changed on every paired read",
  );
  assert.equal(failedPair.isError, true);
  assert.equal(error(failedPair)?.code, "observation_changed");
  assert.equal(
    failedPair.content.some((item) => item.type === "image"),
    false,
  );
  const blockedAfter = await client.callTool({
    name: "macos_menu",
    arguments: menuArgs,
  });
  assert.equal(blockedAfter.isError, true);
  assert.equal(error(blockedAfter)?.code, "observation_required");
  assert.equal(
    (await state()).clicks,
    0,
    "failed pairing did not authorize the menu",
  );
  await writeFile(`${statePath}.cmd.tmp`, "disarm");
  await rename(`${statePath}.cmd.tmp`, `${statePath}.cmd`);
  await until((value) => !value.armed, "disarm before recovery");
  const recovery = await client.callTool({
    name: "macos_observe",
    arguments: { app: bundleId, format: "json" },
  });
  assert.notEqual(recovery.isError, true, JSON.stringify(error(recovery)));
  assert.match(data(recovery)?.observationId ?? "", /^[0-9a-f-]{36}$/);
  const resumed = await client.callTool({
    name: "macos_menu",
    arguments: menuArgs,
  });
  assert.notEqual(resumed.isError, true, JSON.stringify(error(resumed)));
  const resumedData = resumed.structuredContent as
    | { data?: { dispatched?: boolean } }
    | undefined;
  assert.equal(resumedData?.data?.dispatched, true);
  const one = await until(
    (value) => value.clicks === 1,
    "exactly one resumed menu action",
  );
  assert.equal(one.clicks, 1);
  evidence.failedPairGate = {
    raise: raise.structuredContent,
    blockedBefore: error(blockedBefore),
    failedPair: error(failedPair),
    failedState,
    blockedAfter: error(blockedAfter),
    recoveryId: data(recovery)?.observationId,
    finalClicks: one.clicks,
  };
  const fixturePairDiagnostics: Record<string, unknown> = {};
  evidence.fixturePairDiagnostics = fixturePairDiagnostics;
  await verifyFixturePairDiagnostics(
    {
      root,
      artifact,
      binary,
      client,
      fixturePid: fixture.pid,
      fixtureStatePath: statePath,
    },
    fixturePairDiagnostics,
  );
  const titlebarChurn = {
    tolerated: [] as unknown[],
    refused: [] as unknown[],
  };
  evidence.titlebarChurn = titlebarChurn;
  await verifyTitlebarChurnPair({
    client,
    app: bundleId,
    statePath,
    ...titlebarChurn,
  });
  assertUserFocusKept(focus, "Perception fingerprint fixture");
  outcome = "passed";
} catch (caught) {
  failure =
    caught instanceof Error ? (caught.stack ?? caught.message) : String(caught);
} finally {
  await client?.close().catch(() => {});
  fixture?.kill();
  await fixture?.exited;
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        evidence,
        repeat: "bun run vm run 27 perception-fingerprint",
      },
      null,
      2,
    ),
  );
}
assert.equal(outcome, "passed", failure ?? "fingerprint verification failed");
console.log(JSON.stringify({ outcome, artifact }));
