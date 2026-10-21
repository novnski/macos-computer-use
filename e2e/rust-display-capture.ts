// Native whole-display evidence. Never run this suite on the host, even with TCC grants.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { nativePrivacyReceipt } from "./rust-capture-mask-oracle.js";
import {
  eventually,
  waitForNativeCaptureTree,
  waitForNativeTarget,
} from "./rust-capture-readiness.js";
import { captureRefusal } from "./rust-capture-refusals.js";
import {
  DisplayCaptureHarness,
  displayImage,
  root,
} from "./rust-display-capture-fixtures.js";
import {
  assertDisplayPixels,
  assertStackedDisplayPixels,
} from "./rust-display-capture-pixels.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const artifact = resolve(root, `artifacts/rust-display-capture-${Date.now()}`);
const harness = new DisplayCaptureHarness(artifact);
const front = frontmostApp();
const failures: string[] = [];
const refusal = captureRefusal(failures);
const scenarios: Record<string, unknown> = {};
let outcome = "failed";
try {
  const granted = await harness.fixture(
    "dev.novnski.mcu.display.capture-granted",
  );
  const never = await harness.fixture(
    "dev.novnski.mcu.display.capture-sensitive",
    [granted.state],
  );
  const protectedApp = await harness.fixture(
    "dev.novnski.mcu.display.protected.capture-denied",
    [granted.state],
  );
  const blocked = await harness.fixture(
    "dev.novnski.mcu.display.blocked.capture-denied",
    [granted.state],
  );
  await harness.settings({
    ConsentApps: { [never.bundle]: { neverCapture: true } },
    InterfaceSettings: {
      blockedApps: [{ key: blocked.bundle, name: "Display blocked fixture" }],
    },
  });
  const connection = await harness.client(protectedApp.bundle);
  const catalog = await connection.listTools();
  const tool = catalog.tools.find(
    (tool) => tool.name === "mcu_rust_display_screenshot",
  );
  assert.ok(tool, "whole-display capture has an explicit MCP tool");
  assert.deepEqual(tool.inputSchema.required, ["display_id"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  scenarios.schema = tool.inputSchema;
  await waitForNativeTarget(connection, granted.process.pid);
  await waitForNativeCaptureTree(
    connection,
    granted.process.pid,
    "privacy-secret",
  );
  const window = await connection.callTool({
    name: "mcu_rust_screenshot",
    arguments: {
      app: String(granted.process.pid),
      window_id: granted.windowId,
    },
  });
  assert.notEqual(window.isError, true, JSON.stringify(window.content));
  const windowText = window.content.find((item) => item.type === "text");
  assert.ok(windowText);
  const windowMetadata = JSON.parse(windowText.text) as {
    displays: { displayId: number }[];
  };
  assert.ok(windowMetadata.displays.length > 0);
  const displayId = windowMetadata.displays[0].displayId;
  const privacyBefore = await nativePrivacyReceipt(
    granted.state,
    granted.process.pid,
    granted.windowId,
  );
  await writeFile(
    resolve(artifact, "native-privacy-oracle.json"),
    `${JSON.stringify(privacyBefore, null, 2)}\n`,
  );
  const capture = (apps: string[], signal?: AbortSignal) =>
    connection.callTool(
      {
        name: "mcu_rust_display_screenshot",
        arguments: { display_id: displayId, apps },
      },
      { timeout: 15_000, signal },
    );
  const initial = displayImage(
    await capture(harness.fixtures.map((fixture) => fixture.bundle)),
    [granted],
  );
  assert.equal(initial.metadata.display.displayId, displayId);
  assert.equal(
    initial.metadata.captureEngine,
    "screen_capture_kit_window_composite",
  );
  assert.equal(initial.metadata.background, "#28282c");
  assert.equal(initial.metadata.windows.length, 1);
  assert.equal(initial.metadata.windows[0].windowId, granted.windowId);
  assert.ok(initial.metadata.excludedWindows >= 3);
  assert.equal(
    initial.metadata.redactions,
    initial.metadata.windows[0].redactedRegions.length,
  );
  assert.ok(
    initial.metadata.display.scaleX > 0 && initial.metadata.display.scaleY > 0,
  );
  const empty = displayImage(
    await capture(["dev.novnski.mcu.display.nonexistent"]),
    [],
  );
  assert.equal(empty.metadata.windows.length, 0);
  assert.equal(empty.metadata.redactions, 0);
  assert.deepEqual(
    await nativePrivacyReceipt(
      granted.state,
      granted.process.pid,
      granted.windowId,
    ),
    privacyBefore,
    "independent native privacy geometry changed across display capture",
  );
  await assertDisplayPixels(
    artifact,
    initial.metadata,
    initial.png,
    empty.png,
    privacyBefore,
  );
  scenarios.composite = initial.metadata;
  scenarios.emptySelection = empty.metadata;

  const frontOverlay = await harness.fixture(
    "dev.novnski.mcu.display.allowed.capture-denied",
    [granted.state],
  );
  await waitForNativeTarget(connection, frontOverlay.process.pid);
  await waitForNativeCaptureTree(connection, frontOverlay.process.pid);
  const overlayWindow = await connection.callTool({
    name: "mcu_rust_screenshot",
    arguments: {
      app: String(frontOverlay.process.pid),
      window_id: frontOverlay.windowId,
    },
  });
  assert.notEqual(
    overlayWindow.isError,
    true,
    JSON.stringify(overlayWindow.content),
  );
  const stacked = displayImage(
    await capture([granted.bundle, frontOverlay.bundle]),
    [granted, frontOverlay],
  );
  assert.equal(stacked.metadata.windows.length, 2);
  assert.equal(stacked.metadata.windows[0].windowId, frontOverlay.windowId);
  await assertStackedDisplayPixels(artifact, stacked.metadata, stacked.png);
  scenarios.frontToBack = stacked.metadata;

  for (const arguments_ of [
    { display_id: 0, apps: [granted.bundle] },
    { display_id: 4_294_967_295, apps: [granted.bundle] },
    { display_id: displayId, apps: [] },
    { display_id: displayId, apps: Array(51).fill(granted.bundle) },
    { display_id: displayId, apps: ["".padStart(1_025, "x")] },
    { display_id: displayId, app: granted.bundle },
    { display_id: displayId, apps: [granted.bundle], video: true },
  ]) {
    let reply: Awaited<ReturnType<typeof connection.callTool>>;
    try {
      reply = await connection.callTool({
        name: "mcu_rust_display_screenshot",
        arguments: arguments_,
      });
    } catch (error) {
      assert.match(String(error), /invalid|unknown|range|length/i);
      failures.push(String(error));
      continue;
    }
    refusal(
      reply,
      /invalid_input|display_not_found|unknown field|invalid.*param/i,
    );
  }
  scenarios.inputRefusals = failures.length;

  const ambiguous = await harness.fixture(
    "dev.novnski.mcu.display.ambiguous.capture-granted",
    ["--ambiguous-overlap"],
  );
  await waitForNativeTarget(connection, ambiguous.process.pid);
  refusal(
    await capture([ambiguous.bundle]),
    /window.*not.*found|no on-screen CoreGraphics window matched|capture_privacy_incomplete/i,
  );
  scenarios.unscannedSibling = "refused_without_pixels";
  const geometryArm = resolve(harness.privateDirectory, "geometry-race-arm");
  const moving = await harness.fixture(
    "dev.novnski.mcu.display.moving.capture-granted",
    [`--capture-geometry-arm=${geometryArm}`],
  );
  await waitForNativeTarget(connection, moving.process.pid);
  await writeFile(geometryArm, "armed");
  refusal(
    await capture([moving.bundle]),
    /capture_privacy_incomplete|no on-screen CoreGraphics window matched|window_not_found/i,
  );
  await eventually(
    async () => existsSync(`${geometryArm}.resized`),
    "native resize receipt missing",
  );
  assert.equal(await readFile(`${geometryArm}.resized`, "utf8"), "resized");
  scenarios.geometryRace = "transient_native_resize_refused_without_pixels";
  const slow = await harness.fixture(
    "dev.novnski.mcu.display.slow",
    [],
    "e2e/RustSlowReadFixture.swift",
  );
  await waitForNativeTarget(connection, slow.process.pid);
  const receipt = `${slow.state}.slow-read-count`;
  const before = Number(await readFile(receipt, "utf8").catch(() => "0"));
  const controller = new AbortController();
  const cancelled = capture([slow.bundle], controller.signal).then(
    () => "unexpected response",
    (error: unknown) => String(error),
  );
  await eventually(
    async () =>
      existsSync(receipt) && Number(await readFile(receipt, "utf8")) > before,
    "capture did not reach the native slow AX read",
  );
  const abortedAt = performance.now();
  controller.abort();
  assert.match(await cancelled, /abort|cancel/i);
  assert.ok(performance.now() - abortedAt < 1_000);
  const recovery = displayImage(await capture([granted.bundle]), [granted]);
  assert.equal(recovery.metadata.windows.length, 1);
  scenarios.cancellation = {
    outcome: "caller_aborted_no_image_then_fresh_recovery",
    receipt,
  };

  const arm = resolve(harness.privateDirectory, "privacy-race-arm");
  const race = await harness.fixture(
    "dev.novnski.mcu.display.race.capture-granted",
    [`--never-capture-domain=${harness.domain}`, `--never-capture-arm=${arm}`],
  );
  await waitForNativeTarget(connection, race.process.pid);
  await writeFile(arm, "armed");
  refusal(
    await capture([race.bundle]),
    /capture_privacy_incomplete|capture_excluded/i,
  );
  await eventually(
    async () => existsSync(`${arm}.changed`),
    "privacy preference change receipt missing",
  );
  assert.equal(await readFile(`${arm}.changed`, "utf8"), "saved");
  scenarios.preferenceRace = "pending_capture_refused_without_pixels";
  assertUserFocusKept(front, "Rust display capture");
  outcome = "passed";
} finally {
  await harness.close();
  await writeFile(
    resolve(artifact, "result.json"),
    `${JSON.stringify(
      {
        outcome,
        scenarios,
        failures,
        proof: "native_fixture_pixels",
        physicalDisplayMatrix: "central_lane_required",
        cancellationScope:
          "MCP caller abort during AX read; native callback disposal owned by engine gates",
        performance: "not_measured",
      },
      null,
      2,
    )}\n`,
  );
}
console.log(`rust display capture passed: ${artifact}`);
