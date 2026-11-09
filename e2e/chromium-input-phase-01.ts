// Ordered chromium-input scenario phase 1; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import type { Rect } from "./chromium-input.js";
import {
  readChromeIdentity,
  readGuestIdentity,
} from "./chromium-input-runtime-evidence.js";
import {
  assertUserFocusKept,
  foregroundTests,
  launchInBackground,
} from "./focus-guard.js";
export async function phase1(suiteContext: {
  workerApp: typeof import("./chromium-input.js").workerApp;
  socket: typeof import("./chromium-input.js").socket;
  client: typeof import("./chromium-input.js").client;
  root: typeof import("./chromium-input.js").root;
  must: typeof import("./chromium-input.js").must;
  capability: typeof import("./chromium-input.js").capability;
  records: typeof import("./chromium-input.js").records;
  outcome: typeof import("./chromium-input.js").outcome;
  cover: typeof import("./chromium-input.js").cover;
  target: typeof import("./chromium-input.js").target;
  suiteFront: typeof import("./chromium-input.js").suiteFront;
  originalFront: typeof import("./chromium-input.js").originalFront;
  pageCdp: typeof import("./chromium-input.js").pageCdp;
  chromiumSkip: typeof import("./chromium-input.js").chromiumSkip;
  dir: typeof import("./chromium-input.js").dir;
  browserCdp: typeof import("./chromium-input.js").browserCdp;
  Cdp: typeof import("./chromium-input.js").Cdp;
  chromePid: typeof import("./chromium-input.js").chromePid;
  pageUrl: typeof import("./chromium-input.js").pageUrl;
  eventually: typeof import("./chromium-input.js").eventually;
}) {
  const {
    workerApp,
    socket,
    root,
    must,
    records,
    cover,
    target,
    suiteFront,
    originalFront,
    chromiumSkip,
    dir,
    Cdp,
    pageUrl,
    eventually,
  } = suiteContext;

  // ---- MCP server with the staged build worker, before anything is launched ----
  // The harness activates fixtures itself, so this private engine runs under "always". The
  // default "never" refuses every activation and no foreground case could start.
  const foregroundPolicy = resolve(dir, "foreground-policy.json");
  await writeFile(
    foregroundPolicy,
    `${JSON.stringify({ mode: "always", idleSeconds: 30 })}\n`,
    { mode: 0o600 },
  );
  const env = Object.fromEntries(
    Object.entries({
      ...process.env,
      MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: foregroundPolicy,
      MACOS_COMPUTER_USE_APP_PATH: workerApp,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
      MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  suiteContext.client = new Client({
    name: "chromium-input-e2e",
    version: "0.1.0",
  });
  await suiteContext.client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", env),
      stderr: "pipe",
    }),
  );
  const permissions = await must("macos_permissions");
  suiteContext.capability = permissions.pointerInput;
  records.push({ permissions, foregroundTests });
  if (permissions.accessibility !== true) {
    suiteContext.outcome = "blocked";
    throw new Error(
      "Accessibility permission missing: UI verification blocked",
    );
  }
  assert.ok(
    suiteContext.capability,
    "macos_permissions reports pointerInput capability",
  );
  // ---- fixtures and Chrome for Testing, all launched hidden or without activation ----
  // The cover instance starts hidden and reports the displays and the pointer location.
  await cover.launch();
  // Background-only runs need a spare display. Explicit foreground runs (including the VM
  // harness) may use its single display; otherwise the entire matrix was silently blocked.
  const placement = await cover.state();
  const inside = (screen: Rect, point: { x: number; y: number }) =>
    point.x >= screen.x &&
    point.x < screen.x + screen.width &&
    point.y >= screen.y &&
    point.y < screen.y + screen.height;
  const stage = placement.screens
    .filter((screen) => foregroundTests || !inside(screen, placement.pointer))
    .filter((screen) => screen.width >= 1360 && screen.height >= 840)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const runtimeIdentity = readGuestIdentity(placement.screens.length);
  records.push({
    runtimeIdentity,
    machine: `macOS ${runtimeIdentity.macOSVersion} (${runtimeIdentity.macOSBuild}), ${runtimeIdentity.architecture}, ${runtimeIdentity.appKitScreenCount} AppKit screen(s)`,
    screens: placement.screens,
    pointer: placement.pointer,
    stage,
  });
  if (!stage) {
    suiteContext.outcome = "blocked";
    throw new Error(
      foregroundTests
        ? "No display of at least 1360x840: Chromium input verification blocked"
        : "No display of at least 1360x840 without the pointer: background verification blocked (windows would appear where the user works)",
    );
  }
  const chromeAt = {
    x: Math.round(stage.x + 40),
    y: Math.round(stage.y + 60),
  };
  const targetFrame = `${Math.round(stage.x + 900)} ${Math.round(stage.y + 60)} 420 420`;
  records.push({ chromeAt, targetFrame });
  await target.launch(targetFrame);
  suiteFront.afterFixtures = assertUserFocusKept(
    originalFront,
    "fixture launch",
  );

  let pageTargetId = "";
  const evaluate = async <T>(expression: string): Promise<T> => {
    assert.ok(suiteContext.pageCdp);
    const result = await suiteContext.pageCdp.send<{
      result: { value: T };
      exceptionDetails?: unknown;
    }>("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails)
      throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  if (!chromiumSkip) {
    const cache = resolve(homedir(), "Library/Caches/ms-playwright");
    const versions = (await readdir(cache))
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    assert.ok(
      versions[0],
      "Chrome for Testing is not installed in Playwright's cache",
    );
    const chromeApp = resolve(
      cache,
      versions[0],
      "chrome-mac-arm64/Google Chrome for Testing.app",
    );
    // A fresh temporary profile; never the user's Chrome or profile.
    const profile = resolve(dir, "profile");
    // Native pointer input needs a real window, so Chrome cannot run headless here. Chrome
    // activates itself when it shows a startup window even after `open -g` (measured:
    // artifacts/chromium-input-2026-10-16T13-06-48-362Z), so it starts with no window, through
    // LaunchServices without activation, and the page window is created over CDP in the background.
    let devtools = "";
    let version = { webSocketDebuggerUrl: "", Browser: "" };
    const chrome = await launchInBackground(
      chromeApp,
      [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "--password-store=basic",
        "--remote-debugging-port=0",
        "--no-startup-window",
      ],
      async () => {
        const port = (
          await readFile(resolve(profile, "DevToolsActivePort"), "utf8")
        ).split("\n")[0];
        if (!/^\d+$/.test(port)) return undefined;
        devtools = `http://127.0.0.1:${port}`;
        version = (await (await fetch(`${devtools}/json/version`)).json()) as {
          webSocketDebuggerUrl: string;
          Browser: string;
        };
        suiteContext.browserCdp ??= await Cdp.open(
          version.webSocketDebuggerUrl,
        );
        const processes = await suiteContext.browserCdp.send<{
          processInfo: { type: string; id: number }[];
        }>("SystemInfo.getProcessInfo");
        return processes.processInfo.find((item) => item.type === "browser")
          ?.id;
      },
      20000,
    );
    suiteContext.chromePid = chrome.pid;
    assert.ok(suiteContext.browserCdp, "Chrome DevTools connection");
    const liveChrome = await suiteContext.browserCdp.send<{
      product: string;
      revision: string;
    }>("Browser.getVersion");
    assert.equal(
      liveChrome.product,
      version.Browser,
      "Chrome runtime version readbacks agree",
    );
    const chromeIdentity = readChromeIdentity(
      chromeApp,
      chrome.pid,
      liveChrome,
    );
    records.push({ chromeIdentity });
    suiteFront.afterChromeProcess = assertUserFocusKept(
      originalFront,
      "Chrome for Testing process launch",
    );
    const bounds = {
      left: chromeAt.x,
      top: chromeAt.y,
      width: 840,
      height: 720,
    };
    const created = await suiteContext.browserCdp.send<{ targetId: string }>(
      "Target.createTarget",
      { url: pageUrl, newWindow: true, background: true, ...bounds },
    );
    const { windowId } = await suiteContext.browserCdp.send<{
      windowId: number;
    }>("Browser.getWindowForTarget", { targetId: created.targetId });
    await suiteContext.browserCdp.send("Browser.setWindowBounds", {
      windowId,
      bounds,
    });
    const pageTarget = await eventually(
      async () =>
        (
          (await (await fetch(`${devtools}/json/list`)).json()) as {
            id: string;
            type: string;
            url: string;
            webSocketDebuggerUrl: string;
          }[]
        ).find((item) => item.id === created.targetId),
      (item) => item !== undefined,
      15000,
    );
    assert.ok(pageTarget, "fixture page target");
    pageTargetId = pageTarget.id;
    suiteContext.pageCdp = await Cdp.open(pageTarget.webSocketDebuggerUrl);
    records.push({
      chrome: version.Browser,
      chromePid: suiteContext.chromePid,
      executable: chromeApp,
      profile,
    });
    await eventually(
      () => evaluate<boolean>("typeof window.__state === 'function'"),
      (ready) => ready,
      15000,
    );
    // Launching must not have taken the user's foreground (throws if a test app is in front).
    await Bun.sleep(1500);
    suiteFront.afterChromeLaunch = assertUserFocusKept(
      originalFront,
      "Chrome for Testing launch",
    );
  } else records.push({ chromium: chromiumSkip });
  const testPids = () => [suiteContext.chromePid, target.pid, cover.pid];
  const pageTabs = async () => {
    assert.ok(suiteContext.browserCdp);
    const { targetInfos } = await suiteContext.browserCdp.send<{
      targetInfos: { targetId: string; type: string; url: string }[];
    }>("Target.getTargets");
    return targetInfos.filter((item) => item.type === "page");
  };
  return { permissions, pageTargetId, evaluate, testPids, pageTabs };
}
