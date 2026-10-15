import assert from "node:assert/strict";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { BrowserAPI, endBrowserTask } from "../src/browser.js";
import type { Output } from "../src/cua.js";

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
      ? `<!doctype html><html><head><title>Browser MCP fixture</title></head><body><h1>Background browser fixture</h1><label>Name <input aria-label="Name" id="name"></label><button id="save" onclick="document.querySelector('#status').textContent='Saved: '+document.querySelector('#name').value">Save</button><p id="status" role="status">Ready</p></body></html>`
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
      { outcome, failure, logs: logs.filter((item) => item.type === "text") },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, artifact: artifacts }));
}
