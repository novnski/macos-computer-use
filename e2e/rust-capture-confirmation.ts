// VM-only real-process coverage of passive confirmation evidence. A native stand-in presents
// static text; no test answers or dismisses a real macOS dialog or changes privacy grants.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
} from "./focus-guard.js";
import {
  nativeFixture,
  type PromptReceipt,
  permissions,
  server,
  until,
} from "./rust-capture-confirmation-helpers.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-capture-confirmation-${Date.now()}`,
);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const domain = `dev.novnski.macos-computer-use.confirmation.e2e.${process.pid}`;
const observerDomain = `${domain}.readiness`;
const bundleId = "dev.novnski.macos-computer-use.fixture.confirmation-capture";
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
const fixtures: BackgroundApp[] = [];
const clients: Client[] = [];
const evidence: Record<string, unknown> = {};
let outcome = "failed";
let failure: string | undefined;
const userFront = frontmostApp();
let displayId: number;
const capture = (client: Client) =>
  client.callTool(
    { name: "mcu_rust_screenshot", arguments: { app: bundleId } },
    { timeout: 15_000 },
  );
async function client() {
  const connection = await server(root, domain, traceFile);
  clients.push(connection);
  return connection;
}
async function refused(connection: Client) {
  const results: Record<string, string> = {};
  for (const [name, arguments_] of [
    ["mcu_rust_screenshot", { app: bundleId }],
    [
      "mcu_rust_display_screenshot",
      { display_id: displayId, apps: [bundleId] },
    ],
    [
      "mcu_rust_recording_start",
      { app: bundleId, fps: 1, max_duration_seconds: 1 },
    ],
  ] as const) {
    const result = await connection.callTool({ name, arguments: arguments_ });
    const text =
      result.content.find((item) => item.type === "text")?.text ?? "";
    assert.equal(result.isError, true, text);
    assert.match(text, /screen_recording_consent_required/);
    assert.doesNotMatch(text, /PRIVATE_.*_CANARY/);
    assert.equal(
      result.content.some((item) => item.type === "image"),
      false,
    );
    results[name] = text;
  }
  return results;
}
function pendingMarker() {
  try {
    return (
      execFileSync(
        "defaults",
        ["read", domain, "RustCaptureConfirmationPending"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim() === "1"
    );
  } catch {
    return false;
  }
}

try {
  const target = await nativeFixture(
    root,
    privateDirectory,
    "Confirmation Capture",
    bundleId,
    "e2e/CapturePrivacyFixture.swift",
  );
  fixtures.push(target.process);
  await until(async () => {
    const state = JSON.parse(await readFile(target.statePath, "utf8")) as {
      compositorReady?: boolean;
    };
    return state.compositorReady === true;
  }, "capture fixture did not reach the compositor");
  const prompt = await nativeFixture(
    root,
    privateDirectory,
    "Confirmation Stand-in",
    "dev.novnski.macos-computer-use.fixture.capture-confirmation",
    "e2e/RustCaptureConfirmationFixture.swift",
    "screencaptureui",
  );
  fixtures.push(prompt.process);
  const receipt = async (): Promise<PromptReceipt> =>
    JSON.parse(await readFile(prompt.statePath, "utf8"));
  async function mode(value: string) {
    await writeFile(`${prompt.statePath}.cmd`, value);
    await until(async () => {
      const current = await receipt();
      return current.mode === value && current.visible === (value !== "hidden");
    }, `native prompt mode ${value} was not acknowledged on screen`);
  }
  const first = await client();
  const initial = await permissions(first);
  assert.equal(
    initial.accessibility,
    true,
    "central VM must have its offline AX grant",
  );
  assert.equal(
    initial.screenRecording,
    true,
    "central VM must have its offline capture grant",
  );
  assert.equal(initial.screenCapture.lastCapture, "not_attempted");
  assert.equal(initial.screenCapture.observerActive, false);
  evidence.beforeCapture = initial;
  const captured = await capture(first);
  const diagnostic =
    captured.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(captured.isError, false, diagnostic);
  const metadata = JSON.parse(diagnostic) as {
    confirmation: string;
    app: { pid: number };
    displays: { displayId: number }[];
  };
  assert.ok(metadata.displays.length > 0);
  displayId = metadata.displays[0].displayId;
  assert.equal(metadata.app.pid, target.process.pid);
  assert.equal(
    metadata.confirmation,
    "capture_succeeded_system_confirmation_unverified",
  );
  const png = captured.content.find((item) => item.type === "image");
  assert.ok(png && png.type === "image");
  await writeFile(
    resolve(artifact, "first-capture.png"),
    Buffer.from(png.data, "base64"),
  );
  const afterCapture = await permissions(first);
  assert.equal(afterCapture.screenCapture.lastCapture, "succeeded");
  assert.equal(afterCapture.screenCapture.observerActive, true);
  evidence.successIsUnverified = afterCapture;

  // The window title, button title and secure value name this process. Only the unrelated
  // static text is eligible evidence, so none of those other fields may produce a match.
  await mode("unrelated");
  let unrelated = await permissions(first);
  // The real first SCK call can raise macOS's monthly protected picker-bypass notice after its
  // image reply. The VM runner dismisses that real notice without this suite acting on it; wait
  // until the complete passive scan sees only the unrelated stand-in before testing its text.
  await until(async () => {
    unrelated = await permissions(first);
    return unrelated.screenCapture.prompt === "absent";
  }, "real post-capture notice or unrelated stand-in did not settle to absence");
  assert.equal(unrelated.screenCapture.prompt, "absent");
  assert.equal(unrelated.screenCapture.unresolved, false);
  evidence.unrelatedStaticText = unrelated;
  await mode("matching");
  // Do not call the status tool here. Only the background first-capture watcher can save
  // this marker, proving it detects the delayed native window off the screenshot path.
  await until(
    async () => pendingMarker(),
    "first-capture watcher did not persist the delayed prompt",
  );
  const visible = await permissions(first);
  assert.equal(visible.screenCapture.prompt, "visible");
  assert.equal(visible.screenCapture.unresolved, true);
  assert.equal(visible.screenCapture.persistenceAvailable, true);
  evidence.delayedPrompt = { status: visible, refusal: await refused(first) };

  await mode("unreadable");
  const readsBefore = (await receipt()).reads;
  const readStarted = performance.now();
  const unreadable = await permissions(first);
  const elapsedMs = performance.now() - readStarted;
  assert.equal(unreadable.screenCapture.prompt, "indeterminate");
  assert.equal(unreadable.screenCapture.unresolved, true);
  assert.ok(
    elapsedMs < 1_500,
    `passive native fault exceeded its bounded read: ${elapsedMs} ms`,
  );
  await until(
    async () => (await receipt()).reads > readsBefore,
    "native unreadable getter was not reached",
  );
  evidence.unreadablePrompt = {
    status: unreadable,
    elapsedMs,
    refusal: await refused(first),
  };
  await first.close();
  let restarted = await client();
  // A new process must not turn an unreadable protected tree into absence or dispatch SCK
  // merely because no explicit permissions check preceded its first capture request.
  const immediateRefusal = await capture(restarted);
  assert.equal(
    immediateRefusal.isError,
    true,
    JSON.stringify(immediateRefusal.content),
  );
  assert.match(
    JSON.stringify(immediateRefusal.content),
    /screen_recording_consent_required/,
  );
  assert.equal(
    immediateRefusal.content.some((item) => item.type === "image"),
    false,
  );
  assert.equal(pendingMarker(), true);
  evidence.restartCaptureBeforeStatus = immediateRefusal.content;
  const recovered = await permissions(restarted);
  assert.equal(recovered.screenCapture.recoveredPending, true);
  assert.equal(recovered.screenCapture.unresolved, true);
  assert.equal(recovered.screenCapture.prompt, "indeterminate");
  assert.equal(recovered.screenCapture.lastCapture, "not_attempted");
  evidence.restartWhileUnresolved = {
    status: recovered,
    refusal: await refused(restarted),
  };

  const structuralEvidence: Record<string, unknown>[] = [];
  evidence.structuralMissingChildren = structuralEvidence;
  for (const faultMode of [
    "window-missing-children",
    "window-unsupported-children",
    "group-missing-children",
    "group-unsupported-children",
  ]) {
    await mode(faultMode);
    const counter = faultMode.startsWith("window-")
      ? "windowFaults"
      : "groupFaults";
    const faultsBefore = (await receipt())[counter];
    const status = await permissions(restarted);
    await until(
      async () => (await receipt())[counter] > faultsBefore,
      `${faultMode}: the native structural fault was not reached`,
    );
    const observed: Record<string, unknown> = {
      mode: faultMode,
      status,
      pendingMarker: pendingMarker(),
      nativeReceipt: await receipt(),
    };
    structuralEvidence.push(observed);
    assert.equal(status.screenCapture.prompt, "indeterminate", faultMode);
    assert.equal(status.screenCapture.unresolved, true, faultMode);
    assert.equal(pendingMarker(), true, faultMode);
    observed.refusal = await refused(restarted);
    await restarted.close();
    restarted = await client();
    const recoveredFault = await permissions(restarted);
    observed.recovered = recoveredFault;
    assert.equal(
      recoveredFault.screenCapture.recoveredPending,
      true,
      faultMode,
    );
    assert.equal(
      recoveredFault.screenCapture.prompt,
      "indeterminate",
      faultMode,
    );
    assert.equal(recoveredFault.screenCapture.unresolved, true, faultMode);
    assert.equal(pendingMarker(), true, faultMode);
    observed.recoveredRefusal = await refused(restarted);
    observed.recoveredNativeReceipt = await receipt();
  }

  // Keep the marker through restart. This fresh explicit request must conduct its own passive
  // scan, without depending on a caller to ask for permissions before the capture.
  await restarted.close();
  assert.equal(pendingMarker(), true);
  await mode("unrelated");
  // A separate worker/domain waits for the native environment to settle. It cannot clear the
  // tested domain's marker or establish state inside the new capture worker.
  const observer = await server(root, observerDomain, traceFile);
  clients.push(observer);
  await until(async () => {
    const status = await permissions(observer);
    return status.screenCapture.prompt === "absent";
  }, "a complete independent scan did not establish prompt absence");
  await observer.close();
  assert.equal(pendingMarker(), true);
  restarted = await client();
  const fresh = await capture(restarted);
  assert.equal(fresh.isError, false, JSON.stringify(fresh.content));
  const recoveredImage = fresh.content.find((item) => item.type === "image");
  assert.ok(recoveredImage && recoveredImage.type === "image");
  await writeFile(
    resolve(artifact, "recovered-direct-capture.png"),
    Buffer.from(recoveredImage.data, "base64"),
  );
  const absent = await permissions(restarted);
  assert.equal(absent.screenCapture.recoveredPending, true);
  assert.equal(absent.screenCapture.prompt, "absent");
  assert.equal(absent.screenCapture.unresolved, false);
  assert.equal(absent.screenCapture.userChoice, "unverified");
  assert.equal(pendingMarker(), false);
  assert.equal(absent.screenCapture.lastCapture, "succeeded");
  evidence.absenceIsUnverified = absent;
  evidence.freshExplicitCapture = await permissions(restarted);
  await mode("hidden");
  await permissions(restarted);
  await restarted.close();
  const third = await client();
  const settled = await permissions(third);
  assert.equal(settled.screenCapture.recoveredPending, false);
  assert.equal(settled.screenCapture.lastCapture, "not_attempted");
  assert.equal(settled.screenCapture.observerActive, false);
  evidence.restartAfterAbsence = settled;
  // Keep this independent display check after delayed-prompt coverage, so its work cannot
  // consume the first process's finite observer window before the prompt is shown.
  // Empty composition must not invent a native capture outcome.
  const emptyDisplay = await third.callTool({
    name: "mcu_rust_display_screenshot",
    arguments: { display_id: displayId, apps: ["dev.novnski.mcu.nonexistent"] },
  });
  assert.equal(
    emptyDisplay.isError,
    false,
    JSON.stringify(emptyDisplay.content),
  );
  assert.equal(
    (await permissions(third)).screenCapture.lastCapture,
    "not_attempted",
  );
  const display = await third.callTool({
    name: "mcu_rust_display_screenshot",
    arguments: { display_id: displayId, apps: [bundleId] },
  });
  assert.equal(display.isError, false, JSON.stringify(display.content));
  const displayPng = display.content.find((item) => item.type === "image");
  assert.ok(displayPng && displayPng.type === "image");
  await writeFile(
    resolve(artifact, "display-first-capture.png"),
    Buffer.from(displayPng.data, "base64"),
  );
  const displayStatus = await permissions(third);
  assert.equal(displayStatus.screenCapture.lastCapture, "succeeded");
  assert.equal(displayStatus.screenCapture.observerActive, true);
  evidence.displayCaptureIsUnverified = displayStatus;
  const finalReceipt = await receipt();
  assert.equal(finalReceipt.actions, 0);
  assert.equal(finalReceipt.inputEvents, 0);
  assert.equal(finalReceipt.buttonTitleReads, 0);
  assert.equal(finalReceipt.secureValueReads, 0);
  assert.equal(finalReceipt.terminalChildrenReads, 0);
  assert.equal(finalReceipt.active, false);
  evidence.nativeReceipt = finalReceipt;
  assertUserFocusKept(userFront, "Rust passive capture confirmation");
  outcome = "passed";
} catch (error) {
  failure = String(error);
} finally {
  for (const connection of clients) await connection.close().catch(() => {});
  for (const fixture of fixtures) fixture.kill();
  await Promise.all(fixtures.map((fixture) => fixture.exited));
  const trace = await readFile(traceFile, "utf8").catch(() => "");
  try {
    assert.doesNotMatch(
      trace,
      /PRIVATE_.*_CANARY/,
      "protected prompt text must never reach telemetry",
    );
    const marker = execFileSync("defaults", ["export", domain, "-"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    assert.doesNotMatch(marker, /PRIVATE_.*_CANARY/);
  } catch (error) {
    outcome = "failed";
    failure ??= String(error);
  } finally {
    for (const testDomain of [domain, observerDomain]) {
      try {
        execFileSync("defaults", ["delete", testDomain], { stdio: "ignore" });
      } catch {
        /* isolated domain may not have been created */
      }
    }
    await writeFile(
      resolve(artifact, "result.json"),
      `${JSON.stringify({ outcome, failure, evidence, traceFile, scope: "native stand-in; real macOS Allow/Deny not exercised" }, null, 2)}\n`,
    );
  }
}
assert.equal(outcome, "passed", failure ?? "confirmation suite failed");
console.log(`rust capture confirmation passed: ${artifact}`);
