import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type BrowserContext, chromium, type Worker } from "playwright-core";
import type { BrowserAPI } from "../src/browser.js";
import { stageTestWorker } from "./test-worker.js";

/** Newest Playwright-installed Chrome for Testing (the suites' only browser). */
export async function chromeForTesting() {
  const cache = resolve(homedir(), "Library/Caches/ms-playwright");
  const versions = (await readdir(cache))
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const version of versions)
    for (const folder of ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"]) {
      const path = resolve(
        cache,
        version,
        folder,
        "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      );
      if (
        await readFile(path).then(
          () => true,
          () => false,
        )
      )
        return path;
    }
  throw new Error(
    "Chrome for Testing is not installed (npx playwright install chromium)",
  );
}

/**
 * Native-host manifest fields for this checkout's extension (its ID derives from the manifest
 * key), so suites never read the user's Chrome NativeMessagingHosts directory.
 */
export async function nativeHostManifest(root: string) {
  const manifest = JSON.parse(
    await readFile(resolve(root, "extension/manifest.json"), "utf8"),
  ) as { key: string };
  const { createHash } = await import("node:crypto");
  const extensionId = [
    ...createHash("sha256")
      .update(Buffer.from(manifest.key, "base64"))
      .digest()
      .subarray(0, 16),
  ]
    .map((value) => String.fromCharCode(97 + (value >> 4), 97 + (value & 15)))
    .join("");
  return {
    name: "dev.novnski.macos_computer_use",
    description: "E2E browser bridge",
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
}

/**
 * The isolated-profile browser setup every browser suite uses: this checkout's worker on a private
 * daemon socket, this checkout's native host and extension, a fresh profile with mock keychain and
 * basic password store, headless (a visible window would take the user's focus).
 */
export async function launchBrowserHarness(options: {
  root: string;
  artifacts: string;
  socket: string;
  args?: string[];
}) {
  const { root, artifacts, socket } = options;
  const profile = resolve(artifacts, "profile");
  await mkdir(resolve(profile, "NativeMessagingHosts"), { recursive: true });
  process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
  process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
  process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const launcher = resolve(artifacts, "host");
  await writeFile(
    launcher,
    `#!/bin/sh\nexport MACOS_COMPUTER_USE_SOCKET_PATH=${quote(socket)}\nexport MACOS_COMPUTER_USE_APP_PATH=${quote(process.env.MACOS_COMPUTER_USE_APP_PATH)}\nexec ${quote(process.execPath)} ${quote(resolve(root, "dist/browser-host.js"))} "$@"\n`,
  );
  await chmod(launcher, 0o700);
  await writeFile(
    resolve(
      profile,
      "NativeMessagingHosts/dev.novnski.macos_computer_use.json",
    ),
    JSON.stringify({ ...(await nativeHostManifest(root)), path: launcher }),
  );
  const extensionId = new URL(
    (await nativeHostManifest(root)).allowed_origins[0],
  ).host;
  const context: BrowserContext = await chromium.launchPersistentContext(
    profile,
    {
      headless: true,
      executablePath: await chromeForTesting(),
      viewport: null,
      args: [
        "--use-mock-keychain",
        "--password-store=basic",
        `--disable-extensions-except=${resolve(root, "dist/extension")}`,
        `--load-extension=${resolve(root, "dist/extension")}`,
        ...(options.args ?? []),
      ],
    },
  );
  const worker: Worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 15000 }));
  const setup = await context.newPage();
  await setup.goto(`chrome-extension://${extensionId}/setup.html`);
  await setup
    .getByText("Connected to your Mac", { exact: true })
    .waitFor({ timeout: 15000 });
  await setup.close();
  const instance = await worker.evaluate(async () =>
    String((await chrome.storage.local.get("instanceId")).instanceId),
  );
  return {
    context,
    worker,
    profile,
    instance,
    /** Waits until the extension's helper is registered, returning its browser id. */
    async browserId(api: BrowserAPI) {
      for (let i = 0; i < 60; i++) {
        const found = (await api.listBrowsers({ emit: false })).find(
          (item) => item.id === instance,
        );
        if (found) return found.id;
        await sleep(250);
      }
      throw new Error("Native messaging bridge unavailable");
    },
  };
}
