// App-owned Rust engine + real AppKit fixture. No legacy controller or Node evaluator.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { verifyRustGateway } from "./rust-gateway-native.js";
import { resultText } from "./rust-js-connection.js";
import { verifyJsInputWait } from "./rust-js-input-wait.js";
import { verifyProductionCatalog } from "./rust-production-catalog.js";
import { verifyProductionWorker } from "./rust-production-worker.js";
import { harness } from "./rust-workflows-harness.js";
import { socketPath } from "./socket-dir.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("rust-js-app is VM-only");
const headed = process.argv.includes("--headed");
const h = await harness({
  suite: headed ? "rust-presentation" : "rust-js-app",
});
const socket = socketPath("js-app-engine.sock");
const ready = resolve(h.privateDir, "ready");
const stop = resolve(h.privateDir, "stop");
const trace = resolve(h.privateDir, "host.jsonl");
const host = spawn(appBinary(h.root), headed ? [] : ["--engine-host"], {
  cwd: h.root,
  env: privateEngineEnvironment(
    h.root,
    {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(h.privateDir, "activity"),
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN:
        "dev.novnski.macos-computer-use.worker.e2e",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_READY_FILE: ready,
      MACOS_COMPUTER_USE_STOP_FILE: stop,
      MACOS_COMPUTER_USE_TRACE_FILE: trace,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    headed ? "app" : "engine-host",
  ),
  stdio: ["ignore", "ignore", "pipe"],
});
let hostError = "";
host.stderr.on("data", (chunk) => {
  hostError += String(chunk);
});
let failure: unknown;
const receipts: unknown[] = [];
try {
  await eventually(
    async () => existsSync(ready) && existsSync(socket),
    Boolean,
    "Rust engine ready",
  );
  const environment = {
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "0",
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
  };
  const client = await h.connect("js-app", environment);
  const peer = await h.connect("js-peer", environment);
  async function cell(code: string, error?: RegExp) {
    const result = await client.callTool({
      name: "mcu_rust_js",
      arguments: { code, timeout_ms: 15000 },
    });
    assert.equal(result.isError === true, !!error, resultText(result));
    if (error) assert.match(resultText(result), error);
    receipts.push({ code, result });
    return result;
  }
  const app = String(h.fixture.pid);
  const observe = async () => {
    await cell(
      `var app=await cua.getApp(${JSON.stringify(app)}); var tree=await app.getAXState({emit:false}); var ref=tree.split('\\n').find(line=>line.includes('AXButton')&&line.includes('"Increment"')).match(/@[^ ]+/)[0];`,
    );
  };
  await h.reset();
  await observe();
  await cell("await app.press(ref)");
  assert.equal((await h.readState()).count, 1);
  await cell("await app.press(ref)", /observation_required/);
  assert.equal((await h.readState()).count, 1);
  await cell(
    "var oldRef=ref; await app.getAXState({emit:false}); await app.press(oldRef)",
    /stale_ref/,
  );
  await observe();
  await cell(
    "await app.press(ref); throw new Error('after-effect')",
    /Native actions attempted.*press: delivered_unverified/,
  );
  assert.equal((await h.readState()).count, 2);
  await cell("await app.press(ref)", /observation_required/);
  // Coordinate clicks are supported API (marks.md, ocr.md); they still need a fresh look.
  await cell("await app.click([0,0])", /observation_required/);
  const beforeCoordinate = (await h.readState()).count;
  await observe();
  await cell("await app.click([0,0])");
  assert.equal((await h.readState()).count, beforeCoordinate);
  await observe();
  const field = await cell(
    "var text=await app.getAXState({emit:false}); var index=Number(text.split('\\n').find(line=>line.includes('AXTextField')).match(/\\[(\\d+)\\]/)[1]); await app.setValue(index,'Rust native value'); var changed=await app.getAXState({emit:false}); nodeRepl.write(changed.includes('Rust native value'));",
  );
  assert.match(resultText(field), /true/);
  const authority = await cell(
    `var isolated=await cua.call('native.observe',{app:${JSON.stringify(app)}}); nodeRepl.write(JSON.stringify({observationId:isolated.observationId,elementId:isolated.elements.find(e=>e.identifier==='batch.increment').id}));`,
  );
  const ids = JSON.parse(resultText(authority));
  const foreign = await peer.callTool({
    name: "mcu_rust_js",
    arguments: {
      code: `await cua.call('native.action',${JSON.stringify({ operation: "press", ...ids })})`,
    },
  });
  assert.equal(foreign.isError, true);
  assert.match(resultText(foreign), /stale_observation/);
  h.scenarios.push({
    scenario: "native app actions, strict refs and foreign-session refusal",
    count: (await h.readState()).count,
  });
  await observe();
  const image = await cell("var png=await app.getScreenshot(); png");
  const images = image.content.filter((item) => item.type === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, "image/png");
  // A cell with explicit output (the image) does not also print its completion value.
  assert.equal(resultText(image), "");
  assert.match(resultText(await cell("png")), /Binary view: \d+ bytes/);
  const bytes = Buffer.from(images[0].data, "base64");
  await writeFile(resolve(h.artifact, "native-capture.png"), bytes);
  const reemitted = await cell("await nodeRepl.emitImage(png)");
  assert.equal(
    reemitted.content.find((item) => item.type === "image")?.data,
    images[0].data,
  );
  h.scenarios.push({
    scenario: "native PNG capture and byte-preserving re-emission",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const compatibility = await cell(
    "var windows=await app.getWindows({emit:false}); var menus=await app.getMenu({emit:false}); var blockers=await app.getBlockers({emit:false}); nodeRepl.write(JSON.stringify({windows,menus,blockers}));",
  );
  const compatible = JSON.parse(resultText(compatibility));
  assert(compatible.windows.length > 0, "fixture windows are returned");
  assert(
    compatible.windows.some(
      (window: { actionable: boolean }) => window.actionable,
    ),
  );
  assert(compatible.menus.length > 0, "real AppKit menu paths are returned");
  assert(Array.isArray(compatible.blockers));
  await cell(
    "await app.setWindowFrame({width:-1})",
    /frame_offscreen_or_invalid; nothing was sent/,
  );
  // Force quit is supported API now (rust-migration task tracker); bad options still refuse.
  await cell("await app.quit({unsupported:true})", /unsupported option/);
  await cell("await app.getMenu({unsupported:true})", /unsupported option/);
  await cell(
    "await app.invokeMenu(['No Such Fixture Menu'])",
    /menu_item_not_found/,
  );
  assert.equal(
    (await h.readState()).count,
    2,
    "refused compatibility actions did not alter the fixture",
  );
  h.scenarios.push({
    scenario:
      "native windows, menus and blockers through JS with explicit refusal",
    windows: compatible.windows.length,
  });
  const activity = JSON.parse(
    resultText(
      await cell(
        "nodeRepl.write(JSON.stringify(await cua.getActivity({limit:200,emit:false})));",
      ),
    ),
  );
  assert(activity.length > 0, "native actions appear in session activity");
  assert(
    activity.every(
      (row: { session: string }) => row.session === activity[0].session,
    ),
  );
  assert(
    !JSON.stringify(activity).includes("Rust native value"),
    "typed content is absent from activity",
  );
  assert(
    activity.some(
      (row: { delivery: string }) => row.delivery === "delivered_unverified",
    ),
  );
  if (headed) {
    await eventually(
      async () =>
        readFile(resolve(h.privateDir, "activity/history.json"), "utf8").catch(
          () => "",
        ),
      (value) => value.includes('"entries"'),
      "activity journal written",
    );
    const journal = JSON.parse(
      await readFile(resolve(h.privateDir, "activity/history.json"), "utf8"),
    );
    assert.equal(journal.schema, 1);
    assert(journal.entries.length > 0);
    assert(!JSON.stringify(journal).includes("Rust native value"));
    execFileSync("screencapture", [
      "-x",
      resolve(h.artifact, "rust-presentation.png"),
    ]);
    h.scenarios.push({
      scenario:
        "headed Rust presentation persists metadata without typed content",
      entries: journal.entries.length,
    });
  }
  await verifyJsInputWait({
    client,
    trace,
    observe,
    count: async () => (await h.readState()).count,
    scenarios: h.scenarios,
  });
  const gateway = await verifyRustGateway(
    h.root,
    socket,
    resolve(h.privateDir, "gateway.json"),
  );
  await verifyProductionCatalog(
    h.root,
    socket,
    h.fixture.pid,
    resolve(h.privateDir, "production-catalog.json"),
    async () => (await h.readState()).count,
  );
  await verifyProductionWorker(
    h.root,
    socket,
    h.fixture.pid,
    resolve(h.privateDir, "production-worker.json"),
  );
  h.scenarios.push({
    scenario: "Rust gateway sessions use no Node/legacy runtime",
    records: gateway.length,
  });
  await client.close();
  await peer.close();
} catch (error) {
  failure = error;
} finally {
  try {
    await writeFile(
      resolve(h.privateDir, "receipts.json"),
      JSON.stringify(receipts, null, 2),
    );
  } catch (error) {
    failure ??= error;
  }
  try {
    await writeFile(stop, "stop\n");
    await eventually(
      async () => host.exitCode !== null || host.signalCode !== null,
      Boolean,
      "Rust engine stopped",
    );
    assert.equal(host.exitCode, 0, hostError);
  } catch (error) {
    if (host.exitCode === null && host.signalCode === null)
      host.kill("SIGTERM");
    failure ??= error;
  }
  try {
    await h.close(failure);
  } catch (error) {
    failure ??= error;
  }
}
if (failure) throw failure;
