// Real shipped Rust engine refusal execution under the guarded VM-only deny overlay. This does
// not revoke TCC, simulate a grant, capture pixels or claim actual unprivileged-TCC acceptance.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { engineWire } from "./rust-recording-wire.js";
import { socketPath } from "./socket-dir.js";

export async function rustOcrRefusalEvidence(
  root: string,
  parentArtifact: string,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const directory = resolve(parentArtifact, "rust-ocr-refusals");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const candidate = socketPath("ocr-deny.sock");
  const socket = resolve(realpathSync(dirname(candidate)), "ocr-deny.sock");
  const ready = resolve(directory, "ready");
  const stop = resolve(directory, "stop");
  const env = privateEngineEnvironment(root, {
    ...process.env,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    MACOS_COMPUTER_USE_READY_FILE: ready,
    MACOS_COMPUTER_USE_STOP_FILE: stop,
    MACOS_COMPUTER_USE_E2E_SIMULATE_MISSING_GRANTS: "1",
    MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.macos-computer-use.ocr-denied.${process.pid}`,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  });
  const engine = spawn(appBinary(root), ["--engine-host"], {
    env,
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  });
  engine.stdout.resume();
  let stderr = "";
  engine.stderr.on("data", (value) => {
    stderr = `${stderr}${String(value)}`.slice(-8000);
  });
  const wire = engineWire(socket);
  const session = "ocr-denied-native-e2e";
  const receipts: unknown[] = [];
  const call = async (request: object) => {
    const reply = await wire.call(session, request).reply;
    receipts.push({ request, reply });
    return reply;
  };
  let passed = false;
  let originalFailure: unknown;
  try {
    const deadline = performance.now() + 15_000;
    while (
      !(existsSync(ready) && existsSync(socket)) &&
      performance.now() < deadline
    )
      await Bun.sleep(25);
    assert.ok(existsSync(ready) && existsSync(socket), stderr);
    const permissions = await call({
      method: "worker_permissions",
      recheckScreenCapture: false,
    });
    assert.equal(permissions.ok, true, JSON.stringify(permissions));
    const raw = permissions.data?.data as unknown as {
      simulation: string;
      accessibility: boolean;
      screenRecording: boolean;
      screenCapture: { lastCapture: string };
    };
    assert.equal(raw.simulation, "missing_grants_vm_only");
    assert.equal(raw.accessibility, false);
    assert.equal(raw.screenRecording, false);
    const options = {
      method: "perceive",
      observe: {
        target: {
          kind: "query",
          query: "nonexistent-ocr-target-early-preflight",
        },
        limit: 50,
        maxDepth: 8,
        includeBlockers: false,
        requestWebAccessibility: false,
      },
      image: {},
      includeScreenshot: false,
      captureAuthority: false,
    };
    for (const mode of [
      { text: { level: "fast" }, marks: null },
      { text: null, marks: { level: "fast" } },
    ]) {
      const reply = await call({ ...options, ...mode });
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(
        reply.error?.code,
        "screen_recording_not_allowed",
        "Pixel preflight must precede AX/target resolution",
      );
      assert.equal(reply.data, undefined);
    }
    const probe = await call({ method: "capture_probe" });
    assert.equal(probe.ok, true, JSON.stringify(probe));
    const evidence = probe.data?.data as unknown as {
      captureAttempted: boolean;
      usable: boolean;
      confirmation: { lastCapture: string };
    };
    assert.equal(evidence.captureAttempted, false);
    assert.equal(evidence.usable, false);
    assert.equal(evidence.confirmation.lastCapture, "not_attempted");
    // Source audit complements real denial execution: all successful OCR captures still use
    // the engine's exact shared secure-field/confirmation pipeline, rather than a second path.
    // The paired capture moved into service_perception_pair.inc.rs (coherence slice 1), which
    // service_perception.inc.rs includes. Audit both, and require the include itself.
    const perceptionModule = await readFile(
      resolve(root, "crates/mcu-engine/src/service_perception.inc.rs"),
      "utf8",
    );
    assert.ok(
      perceptionModule.includes('include!("service_perception_pair.inc.rs");'),
      "the perception module must include its paired-capture file",
    );
    const perception =
      perceptionModule +
      (await readFile(
        resolve(root, "crates/mcu-engine/src/service_perception_pair.inc.rs"),
        "utf8",
      ));
    const capture = await readFile(
      resolve(root, "crates/mcu-engine/src/native_capture.inc.rs"),
      "utf8",
    );
    const guard = await readFile(
      resolve(root, "crates/mcu-engine/src/service_capture_guard.inc.rs"),
      "utf8",
    );
    // OCR captures through the implicit-observe variant of the shared guard; both variants
    // must reach the one native capture pipeline audited below.
    const guardAudit =
      perception.includes("self.guarded_capture_with_implicit_guard(") &&
      guard.includes(
        "native::capture_implicit_observe(&capture_options, control, started)",
      ) &&
      guard.includes("native::capture(&capture_options, control)") &&
      capture.includes("capture_with_implicit_guard(options, control, None)") &&
      capture.includes(
        "capture_with_implicit_guard(options, control, Some(started))",
      ) &&
      capture.includes("capture_require_confirmation_status(") &&
      capture.includes("capture_require_confirmation_before_dispatch()?") &&
      capture.includes("capture_require_confirmation_answer()?") &&
      capture.includes("redact_capture_rgba(");
    assert.equal(
      guardAudit,
      true,
      "Native OCR bypassed shared capture privacy/confirmation guards",
    );
    await writeFile(
      resolve(directory, "result.json"),
      JSON.stringify(
        {
          outcome: "passed",
          evidenceKind: "guarded_VM_deny_overlay_and_Rust_source_audit",
          actualTccRevocation: false,
          captures: 0,
          guardAudit,
          receipts,
        },
        null,
        2,
      ),
    );
    passed = true;
    return { directory, captures: 0, simulatedDenial: true, guardAudit };
  } catch (error) {
    originalFailure = error;
    throw error;
  } finally {
    if (existsSync(socket))
      await call({ method: "session_disconnected" }).catch(() => {});
    await writeFile(stop, "stop\n").catch(() => {});
    const deadline = performance.now() + 8000;
    while (
      engine.exitCode === null &&
      engine.signalCode === null &&
      performance.now() < deadline
    )
      await Bun.sleep(25);
    if (engine.exitCode === null && engine.signalCode === null) {
      engine.kill("SIGTERM");
      passed = false;
      const terminateDeadline = performance.now() + 3000;
      while (
        engine.exitCode === null &&
        engine.signalCode === null &&
        performance.now() < terminateDeadline
      )
        await Bun.sleep(25);
      if (engine.exitCode === null && engine.signalCode === null)
        engine.kill("SIGKILL");
    }
    await writeFile(resolve(directory, "engine.log"), stderr);
    await writeFile(
      resolve(directory, "receipts.json"),
      JSON.stringify(
        {
          passed,
          originalFailure: originalFailure ? String(originalFailure) : null,
          receipts,
        },
        null,
        2,
      ),
    );
    if (!originalFailure)
      assert.equal(passed, true, "Private Rust OCR engine cleanup failed");
  }
}
