import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import { BrowserAPI, endBrowserTask } from "../src/browser.js";
import type { Output } from "../src/cua.js";
import { NativeWorker } from "../src/native.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const artifacts = resolve(
  root,
  `artifacts/browser-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(artifacts, { recursive: true });
await mkdir(resolve(artifacts, "profile/NativeMessagingHosts"), {
  recursive: true,
});
await copyFile(
  resolve(
    homedir(),
    "Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.novnski.desktop_use.json",
  ),
  resolve(
    artifacts,
    "profile/NativeMessagingHosts/dev.novnski.desktop_use.json",
  ),
);
const fixtureServer = createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(
    request.url?.startsWith("/target")
      ? `<!doctype html><html><head><title>Browser MCP fixture</title></head><body><h1>Background browser fixture</h1><label>Name <input aria-label="Name" id="name"></label><button id="save" onclick="window.count=(window.count||0)+1;(window.times=window.times||[]).push(Date.now());document.querySelector('#status').textContent='Saved: '+document.querySelector('#name').value">Save</button><p id="status" role="status">Ready</p></body></html>`
      : `<!doctype html><title>User foreground fixture</title><h1>This tab stays in front</h1>`,
  );
});
await new Promise<void>((resolve) =>
  fixtureServer.listen(0, "127.0.0.1", resolve),
);
const address = fixtureServer.address();
assert.ok(address && typeof address !== "string");
const fixture = { port: address.port, stop: () => fixtureServer.close() };
const logs: Output[] = [];
const api = new BrowserAPI((item) => logs.push(item));
const before = new Set(
  (await api.listBrowsers({ emit: false })).map((item) => item.id),
);
const cache = resolve(homedir(), "Library/Caches/ms-playwright");
const candidates = (await readdir(cache))
  .filter((name) => /^chromium-\d+$/.test(name))
  .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
const executable = resolve(
  cache,
  candidates[0],
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
);
const context = await chromium.launchPersistentContext(
  resolve(artifacts, "profile"),
  {
    headless: false,
    executablePath: executable,
    viewport: null,
    args: [
      `--disable-extensions-except=${resolve(root, "dist/extension")}`,
      `--load-extension=${resolve(root, "dist/extension")}`,
    ],
  },
);
let outcome = "failed";
let pauseCheck = "not run";
let failure: string | undefined;
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 15000 }));
  worker.on("console", (message) => console.error(message.text()));
  const extensionId = new URL(worker.url()).host;
  const setupPage = await context.newPage();
  await setupPage.goto(`chrome-extension://${extensionId}/setup.html`);
  await setupPage
    .getByText("Connected to your Mac", { exact: true })
    .waitFor({ timeout: 15000 });
  await setupPage.screenshot({ path: resolve(artifacts, "chrome-setup.png") });
  await setupPage.close();
  const target = await context.newPage();
  await target.goto(`http://127.0.0.1:${fixture.port}/target`);
  const foreground = await context.newPage();
  await foreground.goto(`http://127.0.0.1:${fixture.port}/foreground`);
  await foreground.bringToFront();
  let browserId: string | undefined;
  for (let i = 0; i < 40; i++) {
    browserId = (await api.listBrowsers({ emit: false })).find(
      (item) => !before.has(item.id),
    )?.id;
    if (browserId) break;
    await sleep(250);
  }
  if (!browserId) {
    const diagnostics = await worker.evaluate(() => ({
      extensionId: chrome.runtime.id,
    }));
    throw new Error(
      `Native messaging bridge unavailable: ${JSON.stringify(diagnostics)}`,
    );
  }
  const tab = await api.getTab(
    { url: `http://127.0.0.1:${fixture.port}/target` },
    { browser: browserId },
  );
  const targetMeta = await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => tab.url === url);
  }, `http://127.0.0.1:${fixture.port}/target`);
  assert.ok(
    targetMeta && targetMeta.groupId >= 0,
    "attached tab joins an activity group",
  );
  const badge = await target.evaluate(
    () =>
      document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href ?? "",
  );
  assert.ok(
    decodeURIComponent(badge).includes("data-desktop-use-badge"),
    "active favicon cursor badge",
  );
  await tab.playwright
    .getByRole("textbox", { name: "Name" })
    .fill("Independent browser");
  await tab.playwright
    .getByRole("button", { name: "Save", exact: true })
    .click();
  assert.equal(
    await tab.playwright.getByRole("status").innerText(),
    "Saved: Independent browser",
  );
  assert.equal(
    await foreground.evaluate(() => document.visibilityState),
    "visible",
    "browser automation must preserve the user's selected tab",
  );
  const tree = await tab.getAXState({ emit: false, disableDiffing: true });
  const index = tree.match(/\[(\d+)\] textbox "Name"/);
  assert.ok(index, "AX textbox index");
  await tab.setValue(Number(index[1]), "Numeric AX target");
  const updated = await tab.getAXState({ emit: false, disableDiffing: true });
  const button = updated.match(/\[(\d+)\] button "Save"/);
  assert.ok(button, "AX button index");
  await tab.click(Number(button[1]));
  assert.equal(
    await target.locator("#status").innerText(),
    "Saved: Numeric AX target",
  );
  await writeFile(
    resolve(artifacts, "target.png"),
    await tab.getScreenshot({ emit: false }),
  );
  // The agent's screenshot must not contain the injected activity cursor (page content).
  await tab.click([400, 300]);
  await sleep(400);
  const darkPixels = (image: Buffer) =>
    foreground.evaluate(
      async ({ data }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const context = canvas.getContext("2d");
        if (!context) return -1;
        context.drawImage(img, 0, 0);
        const scale = img.width / window.innerWidth;
        const pixels = context.getImageData(
          400 * scale,
          300 * scale,
          24 * scale,
          24 * scale,
        ).data;
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4)
          if (pixels[i] < 90 && pixels[i + 1] < 90 && pixels[i + 2] < 90)
            count++;
        return count;
      },
      { data: image.toString("base64") },
    );
  const rendered = await darkPixels(await target.screenshot());
  const agentImage = Buffer.from(await tab.getScreenshot({ emit: false }));
  await writeFile(resolve(artifacts, "agent-after-click.png"), agentImage);
  assert.ok(rendered > 0, "control: the page shows the activity cursor");
  assert.equal(
    await darkPixels(agentImage),
    0,
    "agent screenshot hides the activity cursor",
  );
  const temporary = await api.createBrowserTab(
    browserId,
    `http://127.0.0.1:${fixture.port}/target?temporary`,
    { sessionName: "E2E" },
  );
  const deliverable = await api.createBrowserTab(
    browserId,
    `http://127.0.0.1:${fixture.port}/target?deliverable`,
    { sessionName: "E2E" },
  );
  await deliverable.markDeliverable();
  await endBrowserTask();
  const remaining = await worker.evaluate(
    async () => await chrome.tabs.query({}),
  );
  assert.ok(
    !remaining.some((item) => String(item.id) === temporary.id),
    "owned temporary tab closes on task completion",
  );
  assert.ok(
    remaining.some((item) => String(item.id) === deliverable.id),
    "deliverable tab stays open",
  );
  const original = remaining.find((item) => item.id === targetMeta.id);
  assert.ok(original, "pre-existing tab stays open");
  assert.equal(
    original.groupId,
    -1,
    "pre-existing tab leaves temporary activity group",
  );
  assert.equal(
    await target.evaluate(
      () => document.querySelector("[data-desktop-use-cursor]") !== null,
    ),
    false,
    "existing tab cursor cleared at task end",
  );
  const restoredIcon = await target.evaluate(
    () =>
      document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href ?? "",
  );
  assert.ok(
    !decodeURIComponent(restoredIcon).includes("data-desktop-use-badge"),
    "existing favicon restored",
  );
  await writeFile(
    resolve(artifacts, "lifecycle.json"),
    JSON.stringify(
      {
        attached: targetMeta,
        remaining: remaining.map((item) => ({
          id: item.id,
          url: item.url,
          groupId: item.groupId,
        })),
        temporary: temporary.id,
        deliverable: deliverable.id,
      },
      null,
      2,
    ),
  );
  const targetUrl = `http://127.0.0.1:${fixture.port}/target`;
  const count = () =>
    target.evaluate(() => (window as unknown as { count?: number }).count ?? 0);
  const domFeedback = () =>
    target.evaluate(() => ({
      cursor: document.querySelector("[data-desktop-use-cursor]") !== null,
      badge: decodeURIComponent(
        document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href ??
          "",
      ).includes("data-desktop-use-badge"),
    }));

  // A real MCP client exits: page feedback is removed from the user's tab.
  const client = new Client({ name: "browser-e2e", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
    }),
  );
  await client.callTool({
    name: "js",
    arguments: {
      code: `var t = await cua.getTab({url: ${JSON.stringify(targetUrl)}}, {browser: ${JSON.stringify(browserId)}}); await t.click([400, 300]); nodeRepl.write("ok")`,
    },
  });
  await sleep(400);
  assert.equal((await domFeedback()).cursor, true, "control: cursor shown");
  await client.close();
  let cleared = await domFeedback();
  for (let i = 0; i < 25 && (cleared.cursor || cleared.badge); i++) {
    await sleep(200);
    cleared = await domFeedback();
  }
  assert.deepEqual(
    cleared,
    { cursor: false, badge: false },
    "client exit clears the page feedback",
  );

  // Pause and Resume from the worker's menu during a running browser loop.
  const helper = resolve(root, "build/MenuControl");
  execFileSync("xcrun", [
    "swiftc",
    "-O",
    "-framework",
    "AppKit",
    resolve(root, "e2e/MenuControl.swift"),
    "-o",
    helper,
  ]);
  const menu = (title: string): { trusted?: boolean; pressed?: boolean } => {
    try {
      return JSON.parse(execFileSync(helper, [title]).toString());
    } catch (error) {
      return JSON.parse(
        String((error as { stdout?: Buffer }).stdout ?? "") || "{}",
      );
    }
  };
  const native = new NativeWorker();
  let leftPaused = false;
  try {
    // An active task shows the menu-bar item the user would click.
    await native.request("browser_activity", { name: "Chrome for Testing" });
    let save = Number(
      (await tab.getAXState({ emit: false, disableDiffing: true })).match(
        /\[(\d+)\] button "Save"/,
      )?.[1],
    );
    const loop = (async () => {
      for (let i = 0; i < 40; i++) {
        await tab.click(save);
        await sleep(100);
      }
    })().then(
      () => "finished",
      (error) => String(error),
    );
    await sleep(800);
    const paused = menu("Pause computer use");
    if (!paused.trusted) {
      await loop;
      pauseCheck = "skipped: the test process lacks Accessibility";
    } else {
      const pausedAt = Date.now();
      const loopResult = await loop;
      await sleep(1200);
      const late = await target.evaluate(
        (since) =>
          ((window as unknown as { times?: number[] }).times ?? []).filter(
            (time) => time > since,
          ).length,
        pausedAt + 1000,
      );
      assert.ok(paused.pressed, "menu Pause pressed");
      assert.notEqual(loopResult, "finished", "Pause stops the input loop");
      assert.equal(late, 0, "no input lands later than 1 s after Pause");
      await target.reload();
      await sleep(1500);
      const pausedTab = await worker.evaluate(
        async (url) => (await chrome.tabs.query({})).find((t) => t.url === url),
        targetUrl,
      );
      assert.equal(pausedTab?.groupId, -1, "paused tab is not re-grouped");
      assert.equal(
        (await domFeedback()).cursor,
        false,
        "no cursor injected while paused",
      );
      const refused = await tab.click([400, 300]).then(
        () => "clicked",
        (error) => String(error),
      );
      assert.match(refused, /operator_paused/, "input while paused is refused");
      assert.ok(menu("Resume computer use").pressed, "menu Resume pressed");
      await sleep(600);
      // A page from the interrupted connection is never used, even through tab.playwright.
      assert.throws(
        () => tab.playwright.url(),
        /interrupted/,
        "tab.playwright refuses the interrupted page",
      );
      save = Number(
        (await tab.getAXState({ emit: false, disableDiffing: true })).match(
          /\[(\d+)\] button "Save"/,
        )?.[1],
      );
      const before = await count();
      await tab.click(save);
      assert.equal(
        await count(),
        before + 1,
        "the same tab binding works after Resume; nothing is replayed",
      );
      pauseCheck = "passed";
    }
  } finally {
    native.close();
    // Never leave the user's computer use paused, even when an assertion above failed.
    leftPaused = menu("Resume computer use").pressed === true;
  }
  assert.equal(leftPaused, false, "worker was not left paused");

  // The native host crashes: the extension reconnects without user action.
  const host = (await api.listBrowsers({ emit: false })).find(
    (item) => item.id === browserId,
  );
  assert.ok(host);
  // Identify the test browser's helper by its registry entry: other Chrome profiles run the same
  // extension (same ID), so matching processes by command line could hit the user's own helper.
  const registry = resolve(
    homedir(),
    "Library/Caches/desktop-use-mcp/browsers",
  );
  let hostPid = 0;
  for (const name of await readdir(registry)) {
    const entry = JSON.parse(
      await readFile(resolve(registry, name), "utf8").catch(() => "{}"),
    ) as { id?: string; pid?: number };
    if (entry.id === browserId && entry.pid) hostPid = entry.pid;
  }
  assert.ok(hostPid > 0, "test browser's native host found");
  process.kill(hostPid, "SIGKILL");
  let reconnected = false;
  for (let i = 0; i < 60 && !reconnected; i++) {
    await sleep(250);
    reconnected = (await api.listBrowsers({ emit: false })).some(
      (item) => item.id === browserId,
    );
  }
  assert.ok(reconnected, "extension reconnects after the native host exits");
  // The binding the agent already holds follows the restarted helper (new port and token):
  // it reads and acts without js_reset, and getTab on the same API returns it.
  const restartedTree = await tab.getAXState({
    emit: false,
    disableDiffing: true,
  });
  const restartedSave = Number(
    restartedTree.match(/\[(\d+)\] button "Save"/)?.[1],
  );
  const beforeRestartClick = await count();
  await tab.click(restartedSave);
  assert.equal(
    await count(),
    beforeRestartClick + 1,
    "existing binding acts after the helper restarts; nothing replayed",
  );
  assert.equal(
    tab.playwright.url(),
    targetUrl,
    "tab.playwright follows the new connection",
  );
  const again = await api.getTab({ url: targetUrl }, { browser: browserId });
  assert.equal(again, tab, "getTab returns the same working binding");
  outcome = "passed";
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
  process.exitCode = 1;
} finally {
  await endBrowserTask();
  await context.close();
  fixture.stop();
  await writeFile(
    resolve(artifacts, "result.json"),
    JSON.stringify(
      {
        outcome,
        failure,
        pauseCheck,
        logs: logs.filter((item) => item.type === "text"),
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, artifact: artifacts }));
}
