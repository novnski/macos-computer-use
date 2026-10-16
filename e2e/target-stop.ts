// Live per-app Stop through the actual status menu, isolated native daemon and Chrome profile.
// Repeat: bun build e2e/target-stop.ts --target node --outfile build/target-stop.mjs --external playwright-core && node build/target-stop.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import { foregroundSkipReason, foregroundTests } from "./focus-guard.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dir = resolve(root, `artifacts/target-stop-${Date.now()}`);
if (!foregroundTests) {
  // A visible Chrome window and the menu-bar Stop take the user's focus.
  await mkdir(dir, { recursive: true });
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ outcome: "skipped", reason: foregroundSkipReason }),
  );
  console.log(`target-stop E2E ${foregroundSkipReason}`);
  process.exit(0);
}
await mkdir(resolve(dir, "profile/NativeMessagingHosts"), { recursive: true });
// Unix-domain socket paths must fit sockaddr_un.sun_path (104 bytes on macOS).
const socket = resolve(root, `build/s-${process.pid}.sock`);
const app = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_APP_PATH = app;
const { NativeWorker } = await import("../src/native.js");
const control = new NativeWorker();
const survivor = new NativeWorker();
const records: { step: string; value?: unknown }[] = [];
const record = (step: string, value?: unknown) => records.push({ step, value });
const server = createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><title>Stop test</title><h1>Stop test</h1><input id="field" aria-label="Field"><button onclick="window.count=(window.count||0)+1">Count</button><script>window.keys=[];for(const type of ['keydown','keyup'])document.addEventListener(type,e=>keys.push({type:e.type,key:e.key,shift:e.shiftKey}));</script>`,
  );
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
assert.ok(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}`;
const hostManifest = JSON.parse(
  await readFile(
    resolve(
      homedir(),
      "Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
    ),
    "utf8",
  ),
);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const launcher = resolve(dir, "host");
await writeFile(
  launcher,
  `#!/bin/sh\nexport MACOS_COMPUTER_USE_SOCKET_PATH=${quote(socket)}\nexport MACOS_COMPUTER_USE_APP_PATH=${quote(app)}\nexec ${quote(process.execPath)} ${quote(resolve(root, "dist/browser-host.js"))} "$@"\n`,
);
await chmod(launcher, 0o700);
await writeFile(
  resolve(
    dir,
    "profile/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
  ),
  JSON.stringify({ ...hostManifest, path: launcher }),
);
const menu = resolve(dir, "menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menu], {
  cwd: root,
  stdio: "pipe",
});
const cache = resolve(homedir(), "Library/Caches/ms-playwright");
const candidates = (await readdir(cache))
  .filter((name) => /^chromium-\d+$/.test(name))
  .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
const context = await chromium.launchPersistentContext(
  resolve(dir, "profile"),
  {
    headless: false,
    viewport: null,
    executablePath: resolve(
      cache,
      candidates[0],
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ),
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${resolve(root, "dist/extension")}`,
      `--load-extension=${resolve(root, "dist/extension")}`,
    ],
  },
);
const clients: Client[] = [];
async function makeClient(label: string) {
  const client = new Client({ name: label, version: "1" });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      env,
      stderr: "pipe",
    }),
  );
  clients.push(client);
  return client;
}
async function js(client: Client, code: string, allowError = false) {
  const response = await client.callTool({
    name: "js",
    arguments: { code, timeout_ms: 15000 },
  });
  const text = (response.content as { type: string; text?: string }[])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  if (!allowError) assert.ok(!response.isError, text);
  return { isError: response.isError === true, text };
}
let outcome = "failed";
try {
  const permissions = await control.request("permissions");
  assert.equal(permissions.accessibility, true);
  record("current signed build and permissions", permissions);
  await survivor.request("observe", { app: "com.apple.finder" });
  record("unrelated native owner registered");
  const aPage = await context.newPage();
  await aPage.goto(`${url}/a`);
  const bPage = await context.newPage();
  await bPage.goto(`${url}/b`);
  const foreground = await context.newPage();
  await foreground.goto(`${url}/foreground`);
  await foreground.bringToFront();
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  let instance = "";
  for (let i = 0; i < 60; i++) {
    const status = await worker.evaluate(async () => ({
      ...(await chrome.storage.local.get("instanceId")),
      ...(await chrome.storage.session.get("connected")),
    }));
    if (status.connected) {
      instance = String(status.instanceId);
      break;
    }
    await sleep(250);
  }
  assert.ok(instance, "native host connected");
  const a = await makeClient("stop-a"),
    b = await makeClient("stop-b");
  const bind = (suffix: string) =>
    `var t=await cua.getTab({url:${JSON.stringify(`${url}/${suffix}`)}},{browser:${JSON.stringify(instance)}});`;
  await js(a, bind("a"));
  await js(b, bind("b"));
  await js(
    a,
    "await t.playwright.getByRole('button',{name:'Count'}).click(); await t.playwright.getByRole('textbox',{name:'Field'}).focus(); var c=await t.capabilities.get('cdp'); await c.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});",
  );
  await js(b, "await t.playwright.getByRole('button',{name:'Count'}).click();");
  record("two browser tasks attached, A holds Shift");
  const feedback = await control.request("feedback");
  const target = (
    feedback.targets as {
      key: string;
      name: string;
      kind: string;
      taskIds: string[];
    }[]
  ).find((row) => row.kind === "browser");
  assert.ok(target && target.taskIds.length === 2, JSON.stringify(feedback));
  record("actual browser row has both task IDs", target);
  const menuResult = JSON.parse(
    execFileSync(
      menu,
      [
        "menu",
        String(permissions.pid),
        target.name,
        `Stop using ${target.name}`,
      ],
      { encoding: "utf8" },
    ),
  );
  assert.equal(menuResult.ok, true);
  record("operator pressed actual per-app Stop", menuResult);
  let stoppedState: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) {
    stoppedState = await control.request("feedback");
    if (
      (stoppedState.stoppedTargets as { key: string }[]).some(
        (row) => row.key === target.key,
      )
    )
      break;
    await sleep(100);
  }
  record("native stop state", stoppedState);
  assert.ok(
    (stoppedState.stoppedTargets as { key: string }[]).some(
      (row) => row.key === target.key,
    ),
  );
  for (let i = 0; i < 40; i++) {
    const released = await aPage.evaluate(() =>
      (
        window as unknown as { keys: { type: string; key: string }[] }
      ).keys.some((key) => key.type === "keyup" && key.key === "Shift"),
    );
    if (released) break;
    await sleep(100);
  }
  const keys = await aPage.evaluate(
    () => (window as unknown as { keys: unknown[] }).keys,
  );
  assert.ok(
    (keys as { type: string; key: string }[]).some(
      (key) => key.type === "keyup" && key.key === "Shift",
    ),
    JSON.stringify(keys),
  );
  record("held Shift released by stop", keys);
  const counts = await Promise.all(
    [aPage, bPage].map((page) =>
      page.evaluate(() => (window as unknown as { count: number }).count),
    ),
  );
  const refused = await Promise.all(
    [a, b].map((client) =>
      js(
        client,
        "await t.playwright.getByRole('button',{name:'Count'}).click();",
        true,
      ),
    ),
  );
  record("both stopped owners refused", refused);
  assert.ok(
    refused.every((reply) => reply.isError),
    JSON.stringify(refused),
  );
  assert.deepEqual(
    await Promise.all(
      [aPage, bPage].map((page) =>
        page.evaluate(() => (window as unknown as { count: number }).count),
      ),
    ),
    counts,
  );
  record("no post-stop clicks reached pages", counts);
  await survivor.request("observe", { app: "com.apple.finder" });
  record("existing unrelated native owner still works");
  assert.equal((await control.request("feedback")).paused, false);
  const c = await makeClient("stop-new-owner");
  await js(c, bind("a"));
  await js(c, "await t.playwright.getByRole('button',{name:'Count'}).click();");
  assert.equal(
    await aPage.evaluate(() => (window as unknown as { count: number }).count),
    counts[0] + 1,
  );
  record("new task can use browser while stopped owners remain blocked");
  assert.equal(
    await foreground.evaluate(() => document.visibilityState),
    "visible",
  );
  record("foreground browser tab preserved");
  await aPage.screenshot({ path: resolve(dir, "after-stop.png") });
  outcome = "passed";
} catch (error) {
  record("failure", String(error));
  process.exitCode = 1;
} finally {
  await Promise.all(clients.map((client) => client.close().catch(() => {})));
  survivor.close();
  await context.close();
  await control
    .request("shutdown_if_idle")
    .catch((error) => record("shutdown", String(error)));
  control.close();
  server.closeAllConnections();
  server.close();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ outcome, records }, null, 2),
  );
  console.log(
    JSON.stringify({ outcome, steps: records.length, artifacts: dir }),
  );
}
