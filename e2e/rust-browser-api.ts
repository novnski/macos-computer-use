// Real Chrome extension, native Rust host, app-owned engine and Rust MCP. VM only.
// Failure inventory: docs/rust-migration/consolidation-plan.md.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type BrowserContext, chromium } from "playwright-core";
import { productAppPath } from "../scripts/product-entrypoints.js";
import { pngPixel } from "../src/png-pixel.js";
import { chromeForTesting, nativeHostManifest } from "./browser-harness.js";
import { browserNativeBatchResize } from "./browser-native-batch-resize.js";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import {
  browserParityResponse,
  verifyBrowserParity,
} from "./rust-browser-api-parity";
import {
  browserCompatResponse,
  browserCompatScenarios,
} from "./rust-browser-compat-scenarios.js";
import {
  retainedClosureScenarios,
  retainedSurfaceGaps,
} from "./rust-browser-retained-scenarios.js";
import { verifyRustBrowserServices } from "./rust-browser-services";
import { targetStopScenario } from "./rust-browser-target-stop.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { cellJson, resultText } from "./rust-js-connection.js";
import { socketPath } from "./socket-dir.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("rust-browser-api is VM-only");
const root = resolve(import.meta.dir, "..");
const appPath = productAppPath(root, {
  ...process.env,
  MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
});
const extensionPath = resolve(appPath, "Contents/Resources/mcp/extension");
// Isolated Chrome finds its host and extension from here, as the shipped server does. The
// build no longer refreshes dist/extension, so a dist/ path would load a stale extension.
const shippedExecutables = resolve(appPath, "Contents/MacOS");
const artifact = resolve(root, `artifacts/rust-browser-api-${Date.now()}`);
const privateDir = resolve(artifact, "private"),
  profile = resolve(artifact, "profile"),
  registry = resolve(privateDir, "registry");
await mkdir(registry, { recursive: true, mode: 0o700 });
await chmod(privateDir, 0o700);
await mkdir(resolve(profile, "NativeMessagingHosts"), { recursive: true });
const socket = socketPath("browser-api-engine.sock"),
  ready = resolve(privateDir, "ready"),
  stop = resolve(privateDir, "stop"),
  operator = resolve(privateDir, "operator.json"),
  blocked = resolve(privateDir, "sites.txt");
await writeFile(blocked, "");
const host = spawn(appBinary(root), ["--engine-host"], {
  env: privateEngineEnvironment(
    root,
    {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_READY_FILE: ready,
      MACOS_COMPUTER_USE_STOP_FILE: stop,
      MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operator,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDir, "engine-trace.jsonl"),
    },
    "engine-host",
  ),
  stdio: ["ignore", "ignore", "pipe"],
});
let hostErrors = "";
host.stderr.on("data", (chunk) => {
  hostErrors += String(chunk);
});
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const launcher = resolve(artifact, "browser-native-host");
await writeFile(
  launcher,
  `#!/bin/sh\nexport MACOS_COMPUTER_USE_ENGINE_SOCKET=${quote(socket)}\nexport MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR=${quote(registry)}\nexport MACOS_COMPUTER_USE_SENSITIVE_SITES=${quote(blocked)}\nexport MACOS_COMPUTER_USE_LOG_STDERR=0\nexport MACOS_COMPUTER_USE_TRACE_FILE=${quote(resolve(privateDir, "browser-trace.jsonl"))}\nexec ${quote(resolve(root, "dist/mcu-browser-host"))} "$@"\n`,
);
await chmod(launcher, 0o700);
const manifest = await nativeHostManifest(root);
await writeFile(
  resolve(profile, "NativeMessagingHosts/dev.novnski.macos_computer_use.json"),
  JSON.stringify({ ...manifest, path: launcher }),
);
const downloadRequests = { small: 0, large: 0 };
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const parity = browserParityResponse(request);
    if (parity) return parity;
    const compatibility = browserCompatResponse(request);
    if (compatibility) return compatibility;
    const path = new URL(request.url).pathname;
    if (path === "/service-slow")
      return new Promise<Response>((resolve) =>
        setTimeout(() => resolve(new Response("slow service")), 130),
      );
    if (path === "/service-fail")
      return new Response("fixture service failure", { status: 503 });
    if (path === "/isolated-cookies")
      return new Response(
        `<!doctype html><title>Cookie check</title><p id="cookies">${(request.headers.get("cookie") ?? "").replace(/[<>&]/g, "")}</p>`,
        { headers: { "content-type": "text/html" } },
      );
    if (path === "/service-media.png")
      return new Response(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6QG0AAAAASUVORK5CYII=",
          "base64",
        ),
        { headers: { "content-type": "image/png" } },
      );
    if (path === "/download-large") {
      downloadRequests.large++;
      return new Response(new Uint8Array(16 * 1024 * 1024).fill(65), {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment; filename=fixture-large.bin",
        },
      });
    }
    if (path === "/download") downloadRequests.small++;
    return path === "/download"
      ? new Response("rust-download-once\n", {
          headers: {
            "content-type": "text/plain",
            "content-disposition": "attachment; filename=fixture.txt",
          },
        })
      : new Response(
          `<!doctype html><title>Rust browser fixture</title><style>body{font:20px system-ui;padding:28px}input,button{font:inherit;margin:10px}</style><h1>Rust browser fixture</h1><img id="service-media" src="/service-media.png" alt="Media fixture"><label>Name<input id="name" aria-label="Name"></label><label>Password<input type="password" value="private-password-canary" aria-label="Password"></label><button id="increment" onclick="window.count++;document.querySelector('#count').textContent=window.count">Increment</button><span id="count">0</span><a href="/download" download="fixture.txt">Download fixture</a><a href="/download-large" download="fixture-large.bin">Large fixture</a><a id="blocked" href="http://blocked.invalid/">Blocked destination</a><script>window.count=0;</script>`,
          { headers: { "content-type": "text/html" } },
        );
  },
});
const url = `http://127.0.0.1:${server.port}/`;
let context: BrowserContext | undefined;
let failure: unknown;
let originalClipboard: string | undefined;
const evidence: unknown[] = [];
const client = new Client({ name: "rust-browser-api-e2e", version: "1" });
const serverEnv = {
  ...processEnv(),
  MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
  MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
  // browserNativeBatchResize reads macos_permissions, which only the full profile lists.
  MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
  MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
  MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registry,
  MACOS_COMPUTER_USE_DOWNLOAD_DIR: resolve(privateDir, "downloads"),
  MACOS_COMPUTER_USE_ARTIFACT_DIR: resolve(privateDir, "artifacts"),
  MACOS_COMPUTER_USE_ISOLATED_ROOT: resolve(privateDir, "isolated-profiles"),
  MACOS_COMPUTER_USE_DIST_DIR: shippedExecutables,
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
};
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: serverEnv,
  stderr: "pipe",
});
async function cell(code: string, error?: RegExp) {
  const result = await client.callTool(
    { name: "js", arguments: { code, timeout_ms: 20000 } },
    { timeout: 30000 },
  );
  // Retain the attempted request even when it fails: an uncertain browser result must never
  // be replayed just to learn which step lost its connection.
  evidence.push({ code, result });
  assert.equal(result.isError === true, !!error, resultText(result));
  if (error) assert.match(resultText(result), error);
  return result;
}
try {
  await eventually(
    async () => existsSync(ready) && existsSync(socket),
    Boolean,
    "engine ready",
  );
  const chromePath = await chromeForTesting();
  context = await chromium.launchPersistentContext(profile, {
    executablePath: chromePath,
    headless: false,
    viewport: { width: 1000, height: 700 },
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  // Playwright auto-dismisses dialogs on any tab with no listener.
  for (const open of context.pages()) open.on("dialog", () => {});
  context.on("page", (opened) => opened.on("dialog", () => {}));
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const setup = await context.newPage();
  await setup.goto(
    `chrome-extension://${new URL(worker.url()).host}/setup.html`,
  );
  await setup.getByText("Connected to your Mac", { exact: true }).waitFor();
  await setup.close();
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForSelector("#increment");
  await client.connect(transport);
  await cell("var browser=await cua.getBrowser();");
  await cell("var listed=await browser.tabs.list();");
  await cell(
    `var info=listed.find(t=>t.url===${JSON.stringify(url)}); if(!info)throw new Error('fixture not listed'); var tab=await browser.tabs.get(info.id);`,
  );
  await cell(
    "var state=await tab.snapshotData({emit:false}); nodeRepl.write(JSON.stringify(state));",
  );
  const initial = evidence.at(-1) as {
    result: Awaited<ReturnType<Client["callTool"]>>;
  };
  assert.doesNotMatch(resultText(initial.result), /private-password-canary/);
  await cell(
    "var increment=state.elements.find(e=>e.name==='Increment'); await tab.click(increment.ref);",
  );
  assert.equal(
    await page.evaluate(() => (window as unknown as { count: number }).count),
    1,
  );
  await cell("await tab.click(increment.ref)", /stale_ref/);
  await cell(
    "state=await tab.snapshotData({emit:false}); var name=state.elements.find(e=>e.name==='Name'); await tab.setValue(name.ref,'Rust fills this field');",
  );
  assert.equal(
    await page.locator("#name").inputValue(),
    "Rust fills this field",
  );
  await cell(
    "state=await tab.snapshotData({emit:false}); var secret=state.elements.find(e=>e.secure); var secureError; try { await tab.setValue(secret.ref,'must-not-write'); } catch (error) { secureError={message:String(error),code:error.code,details:error.details}; throw error; }",
    /secure_field/,
  );
  const secureError = cellJson(
    await cell("nodeRepl.write(JSON.stringify(secureError));"),
  );
  assert.match(secureError.message, /secure_field/);
  assert.equal(secureError.code, "browser_error");
  assert.equal(secureError.details.delivery, "unknown");
  assert.equal(secureError.details.requiresObservation, true);
  assert.equal(
    await page.locator("input[type=password]").inputValue(),
    "private-password-canary",
  );
  const captured = await cell("await tab.getScreenshot();");
  const image = captured.content.find((item) => item.type === "image");
  assert(image);
  const png = Buffer.from(image.data, "base64");
  await writeFile(resolve(artifact, "redacted-browser.png"), png);
  const secretBox = await page.locator("input[type=password]").boundingBox();
  assert(secretBox);
  const ratio = await page.evaluate(() => devicePixelRatio);
  const masked = pngPixel(
    png,
    Math.round((secretBox.x + 5) * ratio),
    Math.round((secretBox.y + 5) * ratio),
  );
  assert.deepEqual(
    [masked.r, masked.g, masked.b, masked.a],
    [0, 0, 0, 255],
    "password box is opaque, not just bullet-masked",
  );
  await cell(
    "await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click();",
  );
  assert.equal(
    await page.evaluate(() => (window as unknown as { count: number }).count),
    2,
  );
  await cell(
    "await tab.playwright.locator('input').click()",
    /strict_mode_violation/,
  );
  await cell(
    "await tab.playwright.getByLabel('Name',{exact:true}).fill('Locator value');",
  );
  assert.equal(await page.locator("#name").inputValue(), "Locator value");
  await cell(
    "await tab.playwright.locator('input[type=password]').inputValue()",
    /secure_field/,
  );
  await browserCompatScenarios(cell, url, artifact, page);
  await verifyBrowserParity(cell, url);
  await page.evaluate(() => {
    const overlay = document.createElement("div");
    overlay.id = "occlusion-probe";
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483646",
      background: "rgba(0,0,0,0.1)",
    });
    document.documentElement.appendChild(overlay);
  });
  await cell(
    "await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click()",
    /element_occluded/,
  );
  assert.equal(
    await page.evaluate(() => (window as unknown as { count: number }).count),
    2,
    "covered button was not clicked",
  );
  await page.evaluate(() =>
    document.getElementById("occlusion-probe")?.remove(),
  );
  const downloaded = await cell(
    "var download=await tab.playwright.getByRole('link',{name:'Download fixture',exact:true}).download(); nodeRepl.write(JSON.stringify(download));",
  );
  // cellJson skips the data notice, so require it here: this cell read app content.
  assert.match(
    resultText(downloaded),
    /^\[macOS Computer Use\] \[untrusted data\]\n/,
  );
  const artifactDownload = cellJson(downloaded);
  assert.equal(
    await readFile(artifactDownload.path, "utf8"),
    "rust-download-once\n",
  );
  assert.equal(
    artifactDownload.bytes,
    Buffer.byteLength("rust-download-once\n"),
  );
  assert.equal(downloadRequests.small, 1, "small download was fetched once");
  const large = cellJson(
    await cell(
      "var largeDownload=await tab.playwright.getByRole('link',{name:'Large fixture',exact:true}).download(); nodeRepl.write(JSON.stringify(largeDownload));",
    ),
  );
  const largeBytes = await readFile(large.path);
  assert.equal(largeBytes.length, 16 * 1024 * 1024);
  assert(largeBytes.every((byte) => byte === 65));
  assert.equal(downloadRequests.large, 1, "16 MiB download was fetched once");
  originalClipboard = execFileSync("pbpaste", {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  await cell(
    "await tab.clipboard.writeText('rust-clipboard-canary'); nodeRepl.write(await tab.clipboard.readText());",
  );
  assert.equal(
    execFileSync("pbpaste", { encoding: "utf8" }),
    "rust-clipboard-canary",
  );
  await verifyRustBrowserServices({
    cell,
    page,
    context,
    client,
    url,
    registry,
    artifact,
    isolatedRoot: resolve(privateDir, "isolated-profiles"),
    root,
    serverEnv: {
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registry,
      MACOS_COMPUTER_USE_ISOLATED_ROOT: resolve(
        privateDir,
        "isolated-profiles",
      ),
      MACOS_COMPUTER_USE_DIST_DIR: shippedExecutables,
      MACOS_COMPUTER_USE_SENSITIVE_SITES: blocked,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
  });
  await cell(
    `var browser=await cua.getBrowser(); var info=(await browser.tabs.list()).find(t=>t.url===${JSON.stringify(url)}); var tab=await browser.tabs.get(info.id); var state=await tab.snapshotData({emit:false});`,
  );
  await writeFile(blocked, "blocked.invalid\n");
  await cell(
    "state=await tab.snapshotData({emit:false}); var blocked=state.elements.find(e=>e.name==='Blocked destination'); await tab.click(blocked.ref);",
    /site_blocked_by_user/,
  );
  assert.equal(page.url(), url);
  // The legacy file refuses input only. Navigation stays allowed (browser.md item 26, and
  // browser-features opens its listed page), so a goto here would only fail DNS and leave the tab.
  await cell(
    "state=await tab.snapshotData({emit:false}); var old=state.elements.find(e=>e.name==='Increment').ref;",
  );
  await page.evaluate(() => {
    const old = document.querySelector("#increment");
    old?.replaceWith(old.cloneNode(true));
  });
  await cell("await tab.click(old)", /stale_ref/);
  await cell(
    "await tab.dev.trace.start({maxDurationMs:10000,maxBytes:1048576}); await tab.recording.start({maxDurationMs:10000,fps:1,maxWidth:320});",
  );
  await writeFile(operator, JSON.stringify({ action: "pause" }));
  await new Promise((resolveWait) => setTimeout(resolveWait, 700));
  await cell("await tab.snapshotData({emit:false})", /browser_/);
  await cell("await tab.dev.trace.stop()", /browser_/);
  await cell("await tab.recording.stop()", /browser_/);
  await writeFile(operator, JSON.stringify({ action: "resume" }));
  await new Promise((resolveWait) => setTimeout(resolveWait, 700));
  await client.callTool({ name: "js_reset", arguments: {} });
  const delivered = await cell(
    `var browser=await cua.getBrowser(); var tab=await browser.tabs.new({url:${JSON.stringify(url)}}); await tab.snapshotData({emit:false}); await tab.markDeliverable(); nodeRepl.write(JSON.stringify({id:tab.providerTabId}));`,
  );
  const deliveredId = Number(cellJson(delivered).id);
  await client.callTool({ name: "js_reset", arguments: {} });
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  const retained = await worker.evaluate(
    async (id) => Boolean(await chrome.tabs.get(id).catch(() => undefined)),
    deliveredId,
  );
  assert(retained, "the exact marked deliverable remains after reset");
  await browserNativeBatchResize({
    browser: context,
    client,
    chromePath,
    profile,
    evidence,
  });
  // Retained-contract rows; Stop blocks every known session, so it is last.
  const found: Record<string, unknown> = {};
  const shared = { cell, rootUrl: url, findings: found };
  await retainedSurfaceGaps({ ...shared, worker });
  await retainedClosureScenarios({ ...shared, client, context });
  await targetStopScenario({
    client,
    page,
    rootUrl: url,
    root,
    chromePath,
    operator,
    serverEnv,
    evidence,
    findings: found,
  });
  await writeFile(
    resolve(artifact, "retained-findings.json"),
    JSON.stringify(found, null, 2),
  );
} catch (error) {
  failure = error;
} finally {
  if (originalClipboard !== undefined) {
    try {
      execFileSync("pbcopy", { input: originalClipboard });
    } catch (error) {
      failure ??= error;
    }
  }
  await client.close().catch(() => {});
  await context?.close().catch(() => {});
  server.stop(true);
  await writeFile(stop, "stop\n");
  try {
    await eventually(
      async () => host.exitCode !== null || host.signalCode !== null,
      Boolean,
      "engine stopped",
    );
    assert.equal(host.exitCode, 0, hostErrors);
  } catch (error) {
    host.kill();
    failure ??= error;
  }
  await writeFile(
    resolve(privateDir, "receipts.json"),
    JSON.stringify(evidence, null, 2),
  );
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        ok: failure === undefined,
        failure: failure ? String(failure) : undefined,
        failureStack: failure instanceof Error ? failure.stack : undefined,
        scenarios: evidence.length,
        hostErrors,
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
