// Settings > Blocked Sites on the Rust path: real Chrome and extension, native Rust host, app-owned
// engine, Rust MCP, no TypeScript host. VM only. The server's request log and chrome.tabs are the
// independent witnesses; result.json and private/receipts.json are the repeatable artifacts.
//
// Failure inventory. Harness: a refusal that DNS would have caused anyway (resolver map plus a real
// pre-rule hit), a TypeScript host or legacy file doing the refusing, sleeping instead of observing a
// rule take effect. Refusal: goto and tabs.new reach exact, www, cased, trailing-dot, deep, https,
// wildcard, path, IDN or raw-form hosts; userinfo bypass; over-blocking a subdomain or sibling prefix;
// a tab already on the site stays usable; back or forward into a blocked entry; a link click; a
// redirect leaving a usable tab; an isolated browser skipping the rules. Lifecycle: rules needing a
// restart, removal not applying, malformed rules or a lost engine failing open, no recovery.
// Redirects in a frame-scoped goto and in a new tab: see rust-blocked-sites-redirects.ts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type BrowserContext, chromium } from "playwright-core";
import { productAppPath } from "../scripts/product-entrypoints.js";
import { chromeForTesting, nativeHostManifest } from "./browser-harness.js";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { policyLifecycleScenarios } from "./rust-blocked-sites-lifecycle.js";
import {
  redirectFixture,
  redirectScenarios,
} from "./rust-blocked-sites-redirects.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { cellJson, resultText } from "./rust-js-connection.js";
import { socketPath } from "./socket-dir.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("rust-blocked-sites is VM-only");

const root = resolve(import.meta.dir, "..");
const appPath = productAppPath(root, {
  ...process.env,
  MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
});
const extensionPath = resolve(appPath, "Contents/Resources/mcp/extension");
const artifact = resolve(root, `artifacts/rust-blocked-sites-${Date.now()}`);
const privateDir = resolve(artifact, "private");
const profile = resolve(artifact, "profile");
const registry = resolve(privateDir, "registry");
await mkdir(registry, { recursive: true, mode: 0o700 });
await chmod(privateDir, 0o700);
await mkdir(resolve(profile, "NativeMessagingHosts"), { recursive: true });
const socket = socketPath("blocked-sites-engine.sock");
const ready = resolve(privateDir, "ready");
const stop = resolve(privateDir, "stop");
// Never created: the legacy input-only list stays empty, so every refusal here comes from Settings.
const legacyFile = resolve(privateDir, "no-legacy-sites.txt");
const domain = `dev.novnski.macos-computer-use.blocked-sites.${process.pid}`;
const settings = resolve(privateDir, "settings.plist");
const hostBinary = resolve(root, "dist/mcu-browser-host");

async function writePolicy(body: string) {
  await writeFile(
    settings,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>InterfaceSettings</key><dict>${body}</dict></dict></plist>`,
  );
  execFileSync("defaults", ["import", domain, settings]);
}
const sitesPolicy = (sites: string[]) =>
  writePolicy(
    `<key>blockedSites</key><array>${sites.map((site) => `<string>${site}</string>`).join("")}</array>`,
  );
await writePolicy("");

const host = spawn(appBinary(root), ["--engine-host"], {
  env: privateEngineEnvironment(
    root,
    {
      ...processEnv(),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: domain,
      MACOS_COMPUTER_USE_READY_FILE: ready,
      MACOS_COMPUTER_USE_STOP_FILE: stop,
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
  `#!/bin/sh\nexport MACOS_COMPUTER_USE_ENGINE_SOCKET=${quote(socket)}\nexport MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR=${quote(registry)}\nexport MACOS_COMPUTER_USE_SENSITIVE_SITES=${quote(legacyFile)}\nexport MACOS_COMPUTER_USE_LOG_STDERR=0\nexport MACOS_COMPUTER_USE_TRACE_FILE=${quote(resolve(privateDir, "browser-trace.jsonl"))}\nexec ${quote(hostBinary)} "$@"\n`,
);
await chmod(launcher, 0o700);
const manifest = await nativeHostManifest(root);
await writeFile(
  resolve(profile, "NativeMessagingHosts/dev.novnski.macos_computer_use.json"),
  JSON.stringify({ ...manifest, path: launcher }),
);

/** Every document request the fixture received, as host:port/path. */
const hits: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request): Response => {
    const path = new URL(request.url).pathname;
    if (path === "/favicon.ico") return new Response("", { status: 404 });
    hits.push(`${request.headers.get("host")}${path}`);
    if (path === "/redirect")
      return new Response("", {
        status: 302,
        headers: { location: `http://blocked.test:${server.port}/landed` },
      });
    const redirect = redirectFixture(path, server.port);
    if (redirect) return redirect;
    return new Response(
      `<!doctype html><title>Blocked sites fixture</title><h1>Fixture</h1><a id="to-blocked" href="http://blocked.test:${server.port}/from-link">Blocked destination</a>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
const port = server.port;
const at = (name: string, path = "/") => `http://${name}:${port}${path}`;
const hitsFor = (name: string) =>
  hits.filter((row) => row.startsWith(`${name.toLowerCase()}:${port}/`));

const evidence: unknown[] = [];
const findings: Record<string, unknown> = {};
const client = new Client({ name: "rust-blocked-sites-e2e", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: {
    ...processEnv(),
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registry,
    MACOS_COMPUTER_USE_SENSITIVE_SITES: legacyFile,
    MACOS_COMPUTER_USE_ARTIFACT_DIR: resolve(privateDir, "artifacts"),
    MACOS_COMPUTER_USE_ISOLATED_ROOT: resolve(privateDir, "isolated-profiles"),
    MACOS_COMPUTER_USE_DIST_DIR: resolve(appPath, "Contents/MacOS"),
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  },
  stderr: "pipe",
});
async function run(code: string) {
  const result = await client.callTool(
    { name: "js", arguments: { code, timeout_ms: 20000 } },
    { timeout: 30000 },
  );
  // A failed cell is retained and never repeated to learn what happened.
  evidence.push({ code, result });
  return result;
}
async function cell(code: string, error?: RegExp) {
  const result = await run(code);
  assert.equal(result.isError === true, !!error, resultText(result));
  if (error) assert.match(resultText(result), error);
  return result;
}
const settle = () => Bun.sleep(400);

let context: BrowserContext | undefined;
let failure: unknown;
let engineStopped = false;

function assertRustOnly(label: string) {
  const processes = execFileSync("/bin/ps", ["-axww", "-o", "command="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).split("\n");
  const typescript = processes.filter((line) =>
    /(browser-host|gateway|dist\/server)\.(js|ts)\b/.test(line),
  );
  assert.deepEqual(typescript, [], `TypeScript runtime present: ${label}`);
  assert.ok(
    processes.some((line) => line.includes(hostBinary)),
    `the Rust native host is running: ${label}`,
  );
}

try {
  await eventually(
    async () => existsSync(ready) && existsSync(socket),
    Boolean,
    "engine ready",
  );
  context = await chromium.launchPersistentContext(profile, {
    executablePath: await chromeForTesting(),
    headless: false,
    viewport: { width: 1000, height: 700 },
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      // A blocked name resolves to the fixture, so only policy can keep a request off it.
      "--host-resolver-rules=MAP *.test 127.0.0.1",
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const setup = await context.newPage();
  await setup.goto(
    `chrome-extension://${new URL(worker.url()).host}/setup.html`,
  );
  await setup.getByText("Connected to your Mac", { exact: true }).waitFor();
  await setup.close();
  await client.connect(transport);
  assertRustOnly("after connect");

  const tabUrl = (id: number) =>
    worker.evaluate(async (tabId) => {
      const tab = await chrome.tabs.get(tabId);
      return tab.pendingUrl ?? tab.url;
    }, id);
  const tabCount = () =>
    worker.evaluate(async () => (await chrome.tabs.query({})).length);
  const open = async (name: string, url: string) => {
    await cell(
      `var ${name}=await browser.tabs.new({url:${JSON.stringify(url)}}); await ${name}.playwright.waitForLoadState('domcontentloaded');`,
    );
    return Number(
      cellJson(
        await cell(
          `nodeRepl.write(JSON.stringify({id:${name}.providerTabId}));`,
        ),
      ).id,
    );
  };
  const goAllowed = async (name: string, id: number, url: string) => {
    const before = hits.length;
    await cell(`await ${name}.goto(${JSON.stringify(url)});`);
    await eventually(
      async () => hits.length > before && (await tabUrl(id)) === url,
      Boolean,
      `allowed navigation reached ${url}`,
    );
  };
  const goRefused = async (
    name: string,
    id: number,
    url: string,
    error = /site_blocked_by_user/,
  ) => {
    const before = [...hits];
    const shown = await tabUrl(id);
    await cell(`await ${name}.goto(${JSON.stringify(url)});`, error);
    await settle();
    assert.deepEqual(hits, before, `no request was sent for ${url}`);
    assert.equal(await tabUrl(id), shown, `the tab stayed put after ${url}`);
  };
  // The canary host exists only in the generation being waited for. A new tab carries no state from
  // an earlier generation, unlike a tab that may already be sitting on a now-listed page.
  const canaryOpens = async (url: string) => {
    const result = await run(
      `var canary=await browser.tabs.new({url:${JSON.stringify(url)}}); await canary.close();`,
    );
    return result.isError !== true;
  };
  let generation = 0;
  const applySites = async (sites: string[]) => {
    const canary = `generation-${++generation}.test`;
    await sitesPolicy([...sites, canary]);
    await eventually(
      async () => !(await canaryOpens(at(canary))),
      Boolean,
      `blocked-site generation ${generation} took effect`,
    );
    return canary;
  };

  await cell("var browser=await cua.getBrowser();");

  // Before any rule the names are reachable, so a later refusal is the policy and not DNS.
  let mainId = await open("main", at("home.test"));
  const openId = await open("onSite", at("blocked.test", "/already-open"));
  const backId = await open("backTab", at("home.test", "/back-0"));
  await goAllowed("backTab", backId, at("blocked.test", "/back-entry"));
  await goAllowed("backTab", backId, at("home.test", "/back-2"));
  const forwardId = await open("forwardTab", at("home.test", "/forward-0"));
  await goAllowed(
    "forwardTab",
    forwardId,
    at("blocked.test", "/forward-entry"),
  );
  await cell("await forwardTab.back();");
  await eventually(
    async () => (await tabUrl(forwardId)) === at("home.test", "/forward-0"),
    Boolean,
    "forward entry set up",
  );
  await goAllowed("main", mainId, at("blocked.test", "/control"));
  await goAllowed("main", mainId, at("home.test"));
  assert.ok(hitsFor("blocked.test").includes(`blocked.test:${port}/control`));

  // Settings stores normalized text; the raw and IDN rows prove the engine path parses each form.
  await applySites([
    "blocked.test",
    "*.wild.test",
    "paths.test/private",
    "münchen.test",
    "https://Mixed.test/",
  ]);
  const before = hitsFor("blocked.test").length;
  for (const url of [
    at("blocked.test"),
    at("www.blocked.test"),
    at("BLOCKED.test"),
    at("blocked.test."),
    at("blocked.test", "/deep/path?query=1"),
    `https://blocked.test:${port}/`,
    at("wild.test"),
    at("a.b.wild.test"),
    at("paths.test", "/private"),
    at("paths.test", "/private/child"),
    at("xn--mnchen-3ya.test"),
    at("mixed.test"),
  ])
    await goRefused("main", mainId, url);
  // Credentials in a URL cannot carry a navigation past the host comparison.
  await goRefused(
    "main",
    mainId,
    `http://user@blocked.test:${port}/`,
    /unsupported_browser_url|site_blocked_by_user/,
  );
  assert.equal(hitsFor("blocked.test").length, before);

  // Rules block exactly what they name.
  for (const url of [
    at("sub.blocked.test"),
    at("blockedxtest.test"),
    at("paths.test", "/public"),
    at("paths.test", "/privateer"),
  ])
    await goAllowed("main", mainId, url);
  await goAllowed("main", mainId, at("home.test"));

  const tabs = await tabCount();
  const beforeNewTab = [...hits];
  await cell(
    `var refusedTab=await browser.tabs.new({url:${JSON.stringify(at("blocked.test", "/new-tab"))}});`,
    /site_blocked_by_user/,
  );
  await settle();
  assert.equal(await tabCount(), tabs, "a refused new tab was not created");
  assert.deepEqual(hits, beforeNewTab);

  // A tab already on the site loses reads as well as input: unlike the legacy list, Settings blocks both.
  const beforeOpen = [...hits];
  for (const code of [
    "await onSite.snapshotData({emit:false});",
    "await onSite.reload();",
    "await onSite.getScreenshot();",
    `await onSite.goto(${JSON.stringify(at("home.test", "/leave"))});`,
  ])
    await cell(code, /site_blocked_by_user/);
  await settle();
  assert.deepEqual(hits, beforeOpen, "the blocked tab sent nothing");
  assert.equal(await tabUrl(openId), at("blocked.test", "/already-open"));

  const beforeHistory = [...hits];
  await cell("await backTab.back();", /site_blocked_by_user/);
  await cell("await forwardTab.forward();", /site_blocked_by_user/);
  await settle();
  assert.deepEqual(hits, beforeHistory);
  assert.equal(await tabUrl(backId), at("home.test", "/back-2"));
  assert.equal(await tabUrl(forwardId), at("home.test", "/forward-0"));

  const beforeClick = [...hits];
  await cell(
    "var linkLook=await main.snapshotData({emit:false}); var link=linkLook.elements.find(e=>e.name==='Blocked destination'); await main.click(link.ref);",
    /site_blocked_by_user/,
  );
  await settle();
  assert.deepEqual(hits, beforeClick, "a refused link click sent nothing");
  assert.equal(await tabUrl(mainId), at("home.test"));

  // A server redirect from an allowed page is refused before the blocked request leaves: the
  // allowed hop reaches the fixture, the blocked one never does.
  const redirectId = await open("redirected", at("home.test", "/redirect-0"));
  const beforeRedirect = hitsFor("blocked.test").length;
  await cell(
    `await redirected.goto(${JSON.stringify(at("away.test", "/redirect"))});`,
    /site_blocked_by_user/,
  );
  await settle();
  assert.ok(
    hits.includes(`away.test:${port}/redirect`),
    "allowed hop was sent",
  );
  assert.equal(
    hitsFor("blocked.test").length,
    beforeRedirect,
    "the redirect to a blocked site sent nothing",
  );
  findings.redirect = { tab: await tabUrl(redirectId) };

  await redirectScenarios({
    context,
    cell,
    settle,
    hits,
    hitsFor,
    at,
    port,
    tabCount,
    findings,
  });
  assertRustOnly("after refusals");

  // An isolated browser takes its rules from the same engine.
  await cell(
    `var isolated=await cua.getBrowser({isolated:true}); var isolatedTab=await isolated.tabs.new({url:'http://127.0.0.1:${port}/isolated'}); await isolatedTab.playwright.waitForLoadState('domcontentloaded');`,
  );
  assert.ok(hits.includes(`127.0.0.1:${port}/isolated`));
  const beforeIsolated = [...hits];
  await cell(
    `await isolated.tabs.new({url:${JSON.stringify(at("blocked.test", "/isolated-new"))}});`,
    /site_blocked_by_user/,
  );
  await cell(
    `await isolatedTab.goto(${JSON.stringify(at("blocked.test", "/isolated-goto"))});`,
    /site_blocked_by_user/,
  );
  await settle();
  assert.deepEqual(hits, beforeIsolated);
  await client.callTool({ name: "js_reset", arguments: {} });
  await cell("var browser=await cua.getBrowser();");
  // Reset closes the tabs this session opened.
  mainId = await open("main", at("home.test"));

  await policyLifecycleScenarios({
    at,
    hitsFor,
    run,
    cell,
    reset: () => client.callTool({ name: "js_reset", arguments: {} }),
    canaryOpens,
    goAllowed,
    mainId,
    lastCanary: `generation-${generation}.test`,
    sitesPolicy,
    writePolicy,
    settle,
    evidence,
  });
  assertRustOnly("before engine stop");

  // With the authority gone nothing is allowed through.
  await writeFile(stop, "stop\n");
  await eventually(
    async () => host.exitCode !== null || host.signalCode !== null,
    Boolean,
    "engine stopped",
  );
  engineStopped = true;
  assert.equal(host.exitCode, 0, hostErrors);
  await run(
    `await browser.tabs.new({url:${JSON.stringify(at("no-engine.test"))}});`,
  ).then((result) => assert.equal(result.isError, true, resultText(result)));
  await settle();
  assert.equal(hitsFor("no-engine.test").length, 0, "no engine, no request");
} catch (error) {
  failure = error;
} finally {
  await client.close().catch(() => {});
  await context?.close().catch(() => {});
  server.stop(true);
  if (!engineStopped) {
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
  }
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
  } catch {
    // The domain may never have been written if setup failed first.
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
        hits,
        findings,
        hostErrors,
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
