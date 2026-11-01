// Real signed app engine, Chrome extension/native host and MCP owner lifecycle; VM only.
// Failure inventory: artifacts/simplicity-wave1-20261101/browser-lease-failure-inventory.md.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { productAppPath } from "../scripts/product-entrypoints.js";
import { chromeForTesting, nativeHostManifest } from "./browser-harness.js";
import { processEnv } from "./rust-action-settle-helpers.js";
import {
  cell,
  connectOwner,
  endpointFor,
  foreignSession,
  idle,
  markerFor,
  type Owner,
  readStatus,
  refusedCleanup,
  refusedUpgrade,
  staleSession,
} from "./rust-browser-resource-support.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { eventually, ready, stop } from "./rust-startup-install-wire.js";
import { socketPath } from "./socket-dir.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-browser-resource-lifecycle-${Date.now()}-${process.pid}`,
);
const privateDir = resolve(artifact, "private");
await mkdir(privateDir, { recursive: true, mode: 0o700 });
await chmod(privateDir, 0o700);
const receipts: unknown[] = [];
const evidence: Record<string, unknown> = {};
const completed: string[] = [];
const clients: Owner[] = [];
const cleanupErrors: string[] = [];
let failure: unknown;
let context: BrowserContext | undefined;
let host: ReturnType<typeof spawn> | undefined;
let hostError = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let socket: string | undefined;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function stagedFile(rootPath: string) {
  for (const entry of await readdir(rootPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = resolve(rootPath, entry.name, "payload/evidence.txt");
    const content = await readFile(path, "utf8").catch(() => undefined);
    if (content === "owned browser payload") return path;
  }
  throw new Error(
    "staged upload bytes were not retained under the owned resource root",
  );
}
async function pageCount(page: Page) {
  return await page.locator("#count").innerText().then(Number);
}
async function observeReleased(
  engineSocket: string,
  uploadRoot: string,
  label: string,
) {
  const samples: unknown[] = [];
  evidence[`${label}CleanupSamples`] = samples;
  const final = await eventually(
    async () => {
      // File absence is sampled before the corresponding engine status, independently of the
      // guardian and the owner. No application-side cleanup response is treated as readback.
      const rootPresent = existsSync(uploadRoot);
      const fileObservedAt = new Date().toISOString();
      const engineStatus = await readStatus(engineSocket);
      if (engineStatus.resourceLeases === 0 && rootPresent) {
        assert(
          !existsSync(uploadRoot),
          "engine released while the owned root remained present",
        );
      }
      const sample = { fileObservedAt, rootPresent, engineStatus };
      samples.push(sample);
      return sample;
    },
    (sample) => !sample.rootPresent && idle(sample.engineStatus),
    `${label}: root absent and app-owned engine idle with no leases`,
    30_000,
  );
  assert(!existsSync(uploadRoot));
  return final;
}
async function uploadAndOpen(owner: Owner, url: string, page: Page) {
  await cell(
    owner,
    "var browser=await cua.getBrowser(); var listed=await browser.tabs.list();",
    receipts,
  );
  await cell(
    owner,
    `var info=listed.find(t=>t.url===${JSON.stringify(url)}); if(!info)throw new Error('fixture tab missing'); var tab=await browser.tabs.get(info.id);`,
    receipts,
  );
  await cell(
    owner,
    "await tab.playwright.getByLabel('Evidence file',{exact:true}).setInputFiles({name:'evidence.txt',mimeType:'text/plain',buffer:new TextEncoder().encode('owned browser payload')});",
    receipts,
  );
  const uploaded = await page.locator("#upload").evaluate(async (node) => {
    const file = (node as HTMLInputElement).files?.item(0);
    return file ? { name: file.name, bytes: await file.text() } : null;
  });
  assert.deepEqual(uploaded, {
    name: "evidence.txt",
    bytes: "owned browser payload",
  });
  return uploaded;
}
async function probe(
  name: string,
  operation: () => Promise<number>,
  page: Page,
  expectedCount: number,
  expectedStatus: number | "non-success" = 403,
) {
  const receipt: {
    name: string;
    status?: number;
    error?: string;
    count?: number;
  } = { name };
  receipts.push(receipt);
  try {
    receipt.status = await operation();
    if (expectedStatus === "non-success")
      assert(receipt.status >= 400, `${name} must be refused`);
    else
      assert.equal(receipt.status, expectedStatus, `${name} must be refused`);
    receipt.count = await pageCount(page);
    assert.equal(
      receipt.count,
      expectedCount,
      `${name} dispatched no page input`,
    );
  } catch (error) {
    receipt.error = String(error);
    throw error;
  }
}
try {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM workflow required",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
    "verified VM required",
  );
  const registry = resolve(privateDir, "registry");
  const profile = resolve(privateDir, "chrome-profile");
  const artifactDir = resolve(privateDir, "browser-artifacts");
  const uploadParent = resolve(artifactDir, "uploads");
  const blocked = resolve(privateDir, "sites.txt");
  await mkdir(registry, { recursive: true, mode: 0o700 });
  await mkdir(resolve(profile, "NativeMessagingHosts"), { recursive: true });
  await writeFile(blocked, "");
  socket = socketPath("browser-resource.sock");
  const engineSocket = socket;
  host = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
        MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.mcu.browser-resource.${process.pid}`,
        MACOS_COMPUTER_USE_TRACE_FILE: resolve(
          privateDir,
          "engine-trace.jsonl",
        ),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["ignore", "ignore", "pipe"],
  });
  host.stderr?.on("data", (chunk) => {
    hostError = `${hostError}${chunk}`.slice(-16000);
  });
  host.on("error", (error) => {
    hostError = `${hostError}\n${error}`;
  });
  const initial = await ready(engineSocket, false);
  assert(
    idle(await readStatus(engineSocket)),
    "private signed engine starts idle",
  );
  evidence.initialEngine = initial;
  const launcher = resolve(privateDir, "browser-native-host");
  await writeFile(
    launcher,
    `#!/bin/sh\nexport MACOS_COMPUTER_USE_ENGINE_SOCKET=${quote(engineSocket)}\nexport MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR=${quote(registry)}\nexport MACOS_COMPUTER_USE_SENSITIVE_SITES=${quote(blocked)}\nexport MACOS_COMPUTER_USE_LOG_STDERR=0\nexport MACOS_COMPUTER_USE_TRACE_FILE=${quote(resolve(privateDir, "browser-trace.jsonl"))}\nexec ${quote(resolve(root, "dist/mcu-browser-host"))} "$@"\n`,
    { mode: 0o700 },
  );
  await chmod(launcher, 0o700);
  await writeFile(
    resolve(
      profile,
      "NativeMessagingHosts/dev.novnski.macos_computer_use.json",
    ),
    JSON.stringify({ ...(await nativeHostManifest(root)), path: launcher }),
  );
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<!doctype html><title>Browser lifecycle fixture</title><label>Evidence file<input id="upload" type="file"></label><button id="increment" onclick="document.querySelector('#count').textContent=String(Number(document.querySelector('#count').textContent)+1)">Increment</button><output id="count">0</output><div id="gate"></div>`,
        { headers: { "content-type": "text/html" } },
      ),
  });
  const url = `http://127.0.0.1:${server.port}/`;
  const extensionPath = resolve(
    productAppPath(root, {
      ...process.env,
      MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    }),
    "Contents/Resources/mcp/extension",
  );
  context = await chromium.launchPersistentContext(profile, {
    executablePath: await chromeForTesting(),
    headless: false,
    viewport: { width: 1000, height: 700 },
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 15000 }));
  const setup = await context.newPage();
  await setup.goto(
    `chrome-extension://${new URL(worker.url()).host}/setup.html`,
  );
  await setup
    .getByText("Connected to your Mac", { exact: true })
    .waitFor({ timeout: 15000 });
  await setup.close();
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForSelector("#increment");
  const serverEnv = {
    MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registry,
    MACOS_COMPUTER_USE_SENSITIVE_SITES: blocked,
    MACOS_COMPUTER_USE_ARTIFACT_DIR: artifactDir,
    MACOS_COMPUTER_USE_DOWNLOAD_DIR: resolve(privateDir, "downloads"),
    MACOS_COMPUTER_USE_ISOLATED_ROOT: resolve(privateDir, "isolated"),
    MACOS_COMPUTER_USE_DIST_DIR: resolve(root, "dist"),
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDir, "server-trace.jsonl"),
  };

  const normal = await connectOwner(root, serverEnv, "normal", clients);
  evidence.normalUpload = await uploadAndOpen(normal, url, page);
  const marker = await markerFor(
    uploadParent,
    engineSocket,
    registry,
    normal,
    privateDir,
    "normal",
  );
  const endpoint = await endpointFor(registry, marker);
  evidence.normalStagedFile = await stagedFile(marker.recovery.uploadRoot);
  const live = await readStatus(engineSocket);
  assert.equal(live.activeSessions, 1);
  assert.equal(live.resourceLeases, 1);
  evidence.normalLive = live;
  await cell(
    normal,
    "await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click();",
    receipts,
  );
  assert.equal(
    await pageCount(page),
    1,
    "real browser action changes the fixture once",
  );
  evidence.foreignEngineRequest = await foreignSession(
    engineSocket,
    normal.session,
  );
  await probe(
    "foreign-session",
    () =>
      refusedUpgrade(endpoint, marker, { session: `foreign-${randomUUID()}` }),
    page,
    1,
  );
  await probe(
    "foreign-task",
    () => refusedUpgrade(endpoint, marker, { task: `foreign-${randomUUID()}` }),
    page,
    1,
  );
  const wrongLease = {
    ...marker.recovery,
    lease: { ...marker.recovery.lease, leaseToken: randomUUID() },
  };
  await probe(
    "foreign-lease-token",
    () => refusedUpgrade(endpoint, marker, { recovery: wrongLease }),
    page,
    1,
  );
  await probe(
    "forged-cleanup-lease",
    () => refusedCleanup(endpoint, wrongLease),
    page,
    1,
    "non-success",
  );
  await probe(
    "cleanup-before-owner-close",
    () => refusedCleanup(endpoint, marker.recovery),
    page,
    1,
    "non-success",
  );
  assert(
    existsSync(marker.recovery.uploadRoot),
    "refusals leave the owner's root intact",
  );
  assert.equal((await readStatus(engineSocket)).resourceLeases, 1);
  await cell(
    normal,
    "await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click();",
    receipts,
  );
  assert.equal(
    await pageCount(page),
    2,
    "original binding remains usable after refusal",
  );
  completed.push("content-and-foreign-refusals");

  const closing = normal.client.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  evidence.normalReleased = await observeReleased(
    engineSocket,
    marker.recovery.uploadRoot,
    "normal",
  );
  const closeError = await closing;
  if (closeError) throw closeError;
  assert.deepEqual(
    normal.transport.exit,
    { code: 0, signal: null },
    "normal stdin disconnect exits without a signal",
  );
  evidence.normalExit = normal.transport.exit;
  evidence.staleEngineRequest = await staleSession(
    engineSocket,
    normal.session,
  );
  await probe(
    "stale-released-lease",
    () => refusedUpgrade(endpoint, marker),
    page,
    2,
  );
  assert(idle(await readStatus(engineSocket)));
  completed.push("clean-disconnect-and-stale-refusal");

  const crashed = await connectOwner(root, serverEnv, "crash", clients);
  evidence.crashUpload = await uploadAndOpen(crashed, url, page);
  const crashMarker = await markerFor(
    uploadParent,
    engineSocket,
    registry,
    crashed,
    privateDir,
    "crash",
  );
  assert.notEqual(crashMarker.recovery.uploadRoot, marker.recovery.uploadRoot);
  evidence.crashStagedFile = await stagedFile(crashMarker.recovery.uploadRoot);
  const child = crashed.transport.child;
  assert(child?.pid && child.pid > 0 && child.pid !== process.pid);
  assert.equal(crashMarker.recovery.lease.owner.pid, child.pid);
  const command = execFileSync(
    "/bin/ps",
    ["-p", String(child.pid), "-o", "command="],
    { encoding: "utf8" },
  ).trim();
  assert(
    command.startsWith(resolve(root, "dist/mcu-server")),
    "kill only the test-owned mcu-server child",
  );
  const crashLive = await readStatus(engineSocket);
  assert.equal(crashLive.activeSessions, 1);
  assert.equal(crashLive.resourceLeases, 1);
  evidence.crashLive = crashLive;
  let settled = false;
  const pending = cell(
    crashed,
    "await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click(); await tab.playwright.getByText('Release gate',{exact:true}).waitFor({timeout:25000}); await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click();",
    receipts,
  ).then(
    (result) => {
      settled = true;
      return { result };
    },
    (error) => {
      settled = true;
      return { error: String(error) };
    },
  );
  await eventually(
    () => pageCount(page),
    (count) => count === 3,
    "first browser click occurred before owner SIGKILL",
  );
  assert.equal(settled, false, "browser sequence is pending at owner death");
  assert.equal(child.exitCode, null, "owned MCP child is still running");
  assert.equal(child.signalCode, null, "owned MCP child has not been signaled");
  const killedAt = new Date().toISOString();
  assert(child.kill("SIGKILL"), "signal sent to the exact owned MCP child");
  const crashedExit = await crashed.transport.waitForExit();
  assert.deepEqual(crashedExit, { code: null, signal: "SIGKILL" });
  await page.locator("#gate").evaluate((node) => {
    node.textContent = "Release gate";
  });
  const samples: { at: string; count: number }[] = [];
  evidence.crashEffectSamples = samples;
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    const count = await pageCount(page);
    samples.push({ at: new Date().toISOString(), count });
    assert.equal(count, 3, "no next browser input after owner SIGKILL");
    await Bun.sleep(50);
  }
  evidence.crashReleased = await observeReleased(
    engineSocket,
    crashMarker.recovery.uploadRoot,
    "crash",
  );
  evidence.crash = {
    ownerPid: child.pid,
    killedAt,
    exit: crashedExit,
    pending: await pending,
  };
  assert.equal(await pageCount(page), 3);
  completed.push("sigkill-no-late-effect-and-cleanup");
} catch (error) {
  failure = error;
} finally {
  for (const owner of clients) {
    try {
      await owner.client.close();
    } catch (error) {
      cleanupErrors.push(`MCP close: ${String(error)}`);
      owner.transport.detach();
    }
  }
  if (socket && existsSync(socket)) {
    try {
      const remaining = await readStatus(socket);
      evidence.finalEngineBeforeStop = remaining;
      if (!idle(remaining)) {
        cleanupErrors.push("engine remains busy or owns unconfirmed resources");
      } else {
        await stop(socket);
        if (host) {
          await eventually(
            async () => host?.exitCode !== null || host?.signalCode !== null,
            Boolean,
            "owned engine exited",
          );
          assert.equal(host.exitCode, 0, hostError);
          assert.equal(host.signalCode, null);
        }
      }
    } catch (error) {
      cleanupErrors.push(`engine cleanup: ${String(error)}`);
    }
  }
  try {
    await context?.close();
  } catch (error) {
    cleanupErrors.push(`Chrome cleanup: ${String(error)}`);
  }
  try {
    server?.stop(true);
  } catch (error) {
    cleanupErrors.push(`fixture cleanup: ${String(error)}`);
  }
  if (host && host.exitCode === null && host.signalCode === null) {
    host.stderr?.destroy();
    host.unref();
  }
  await writeFile(
    resolve(privateDir, "receipts.json"),
    JSON.stringify(
      {
        receipts,
        evidence,
        hostError,
        failure: failure ? String(failure) : null,
        cleanupErrors,
        clients: clients.map((owner) => ({
          session: owner.session,
          exit: owner.transport.exit,
          stderr: owner.transport.stderr,
        })),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        suite: "rust-browser-resource-lifecycle",
        ok: !failure && cleanupErrors.length === 0,
        completed,
        failure: failure ? "See private/receipts.json" : null,
        cleanupErrorCount: cleanupErrors.length,
        receipts: "private/receipts.json",
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}
console.log(
  `rust-browser-resource-lifecycle artifact: ${artifact}/result.json`,
);
if (failure || cleanupErrors.length)
  throw new Error("browser lifecycle failed; see private/receipts.json");
