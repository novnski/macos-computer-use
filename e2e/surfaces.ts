import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import { BrowserAPI } from "../src/browser";
import { queryWorker } from "../src/native";
import { foregroundTests } from "./focus-guard.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

// Failure contracts: research/feature-audit-20261015/IMPLEMENTATION-PLAN.md.
// This runs through MCP, its evaluator, the separate service, native host, extension and Chrome.
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const directory = resolve(root, `artifacts/surfaces-${Date.now()}`);
await mkdir(resolve(directory, "profile/NativeMessagingHosts"), {
  recursive: true,
});
// This checkout's native host and worker on a private daemon socket (short enough for sun_path),
// so the run never exercises another checkout's host or the shared worker.
const socket = resolve(
  homedir(),
  `Library/Caches/macos-computer-use/s-${process.pid}.sock`,
);
// The worker launches from the shared stable test path (one capture approval for all checkouts).
process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const launcher = resolve(directory, "host");
await writeFile(
  launcher,
  `#!/bin/sh\nexport MACOS_COMPUTER_USE_SOCKET_PATH=${quote(socket)}\nexport MACOS_COMPUTER_USE_APP_PATH=${quote(process.env.MACOS_COMPUTER_USE_APP_PATH)}\nexec ${quote(process.execPath)} ${quote(resolve(root, "dist/browser-host.js"))} "$@"\n`,
);
await chmod(launcher, 0o700);
await writeFile(
  resolve(
    directory,
    "profile/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
  ),
  JSON.stringify({
    ...JSON.parse(
      await readFile(
        resolve(
          homedir(),
          "Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
        ),
        "utf8",
      ),
    ),
    path: launcher,
  }),
);
await mkdir(resolve(directory, "profile/Default"), { recursive: true });
await writeFile(
  resolve(directory, "profile/Default/Preferences"),
  JSON.stringify({
    download: {
      default_directory: resolve(directory, "downloads"),
      prompt_for_download: false,
    },
  }),
);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSX79HwAEkwJyez9mOgAAAABJRU5ErkJggg==";
const server = createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  if (request.url === "/frame") {
    response.end('<button id="frame-button">Frame action</button>');
    return;
  }
  response.end(
    `<!doctype html><meta charset="utf-8"><title>Portable browser fixture</title><style>body{font:18px system-ui;padding:30px}button,input{font:inherit;margin:8px}img{width:70px;height:70px}iframe{display:block;height:90px}#scroller{height:90px;overflow:auto}</style><h1>Browser surfaces</h1><label>Name<input id="name" aria-label="Name"></label><button id="save" onclick="count++;document.querySelector('#status').textContent='Saved '+count+': '+document.querySelector('#name').value">Save</button><button id="dialog" onclick="document.querySelector('#answer').textContent=prompt('Fixture prompt','initial')">Prompt</button><button id="delay" onclick="setTimeout(()=>{document.querySelector('#delayed').hidden=false},200)">Reveal later</button><button id="delayed" hidden onclick="count++;document.querySelector('#status').textContent='Delayed '+count">Delayed save</button><p id="status" role="status">Ready</p><p id="answer"></p><img id="image" alt="Pixel fixture" src="data:image/png;base64,${png}"><iframe src="/frame"></iframe><div id="scroller" tabindex="0"><div style="height:800px">Scrollable region</div></div><script>window.count=0;console.log('fixture-loaded')</script>`,
  );
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
assert.ok(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}/target`;
const inventory = new BrowserAPI(() => {});
const before = new Set(
  (await inventory.listBrowsers({ emit: false })).map((browser) => browser.id),
);
const cache = resolve(homedir(), "Library/Caches/ms-playwright");
const versions = (await readdir(cache))
  .filter((name) => /^chromium-\d+$/.test(name))
  .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
const context = await chromium.launchPersistentContext(
  resolve(directory, "profile"),
  {
    executablePath: resolve(
      cache,
      versions[0],
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ),
    // A visible Chrome window would take the user's focus.
    headless: !foregroundTests,
    viewport: null,
    args: [
      // Keep Chrome off the user's login keychain (no Safe Storage password prompt).
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${resolve(root, "dist/extension")}`,
      `--load-extension=${resolve(root, "dist/extension")}`,
    ],
  },
);
const client = new Client({ name: "surfaces-e2e", version: "1" });
const records: unknown[] = [];
let outcome = "failed",
  failure: string | undefined;
const run = async (code: string, error = false) => {
  const start = Date.now();
  const result = await client.callTool({
    name: "js",
    arguments: { code, timeout_ms: 15000 },
  });
  const texts = result.content
    .filter((item) => item.type === "text")
    .map((item) => (item as { text: string }).text);
  records.push({ code, durationMs: Date.now() - start, result });
  if (!error) assert.notEqual(result.isError, true, texts.join("\n"));
  return {
    result,
    text: texts.join("\n"),
    durationMs: Date.now() - start,
    value: () =>
      JSON.parse(
        [...texts]
          .reverse()
          .find((text) => text.startsWith("E2E:"))
          ?.slice(4) ?? "null",
      ),
  };
};
const value = async (expression: string) =>
  (
    await run(`nodeRepl.write('E2E:'+JSON.stringify((${expression}) ?? null))`)
  ).value();
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const setup = await context.newPage();
  await setup.goto(
    `chrome-extension://${new URL(worker.url()).host}/setup.html`,
  );
  await setup
    .getByText("Connected to your Mac", { exact: true })
    .waitFor({ timeout: 15000 });
  await setup.close();
  const target = await context.newPage();
  target.on("dialog", () => {}); // The fixture observer must not auto-dismiss agent-owned dialogs.
  await target.goto(url);
  const front = await context.newPage();
  await front.goto(`http://127.0.0.1:${address.port}/foreground`);
  await front.bringToFront();
  let browserId: string | undefined;
  for (let i = 0; i < 40 && !browserId; i++) {
    browserId = (await inventory.listBrowsers({ emit: false })).find(
      (browser) => !before.has(browser.id),
    )?.id;
    if (!browserId) await sleep(250);
  }
  assert.ok(browserId);
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [resolve(root, "dist/server.js")],
      stderr: "pipe",
      env: {
        ...(process.env as Record<string, string>),
        MACOS_COMPUTER_USE_ARTIFACT_DIR: resolve(directory, "exports"),
      },
    }),
  );
  await run(
    `var browser = await cua.getBrowser({id:${JSON.stringify(browserId)}}); var tab = await cua.getTab({url:${JSON.stringify(url)}},{browser:${JSON.stringify(browserId)}});`,
  );
  assert.equal(await value("browser.browserId"), browserId);
  assert.ok(
    ((await value("await browser.tabs.list()")) as unknown[]).length >= 2,
  );
  assert.ok(
    ((await value("await browser.user.openTabs()")) as { url: string }[]).some(
      (tab) => tab.url === url,
    ),
  );
  await run("await browser.nameSession('Surface E2E')");
  const groups = await worker.evaluate(() => chrome.tabGroups.query({}));
  assert.ok(groups.some((group) => group.title?.includes("Surface E2E")));
  await run(
    "var field = tab.playwright.getByRole('textbox',{name:'Name'}); await field.fill('remote service'); await tab.playwright.getByRole('button',{name:'Save',exact:true}).click()",
  );
  assert.equal(
    await target.locator("#status").innerText(),
    "Saved 1: remote service",
  );
  assert.equal(await value("await tab.url()"), url);
  assert.equal(await value("await tab.title()"), "Portable browser fixture");
  assert.equal(await front.evaluate(() => document.visibilityState), "visible");
  // A second extension client must see existing execution contexts and keep its page usable.
  const second = await inventory.getTab({ url }, { browser: browserId });
  assert.equal(
    await second.playwright.evaluate(() => document.title),
    "Portable browser fixture",
  );
  assert.equal(
    await value("await tab.playwright.evaluate(()=>document.title)"),
    "Portable browser fixture",
  );
  const pending = await run(
    "tab.playwright.waitForTimeout(220); nodeRepl.write('issued')",
  );
  assert.ok(pending.durationMs >= 200);
  await run(
    "await tab.playwright.getByRole('button',{name:'Reveal later'}).click(); tab.playwright.getByRole('button',{name:'Delayed save'}).click(); throw new Error('after-issued-action')",
    true,
  );
  assert.equal(await target.locator("#status").innerText(), "Delayed 2");
  const caught = await run(
    "try { await tab.playwright.locator('#missing').click({timeout:100}) } catch(e) {nodeRepl.write('caught')} ",
  );
  assert.ok(caught.text.includes("caught"));
  const uncaught = await run(
    "tab.playwright.locator('#missing').click({timeout:100});",
    true,
  );
  assert.equal(uncaught.result.isError, true);
  await run(
    "var saved = tab.playwright.getByRole('button',{name:'Save',exact:true}); setTimeout(()=>saved.click(),150)",
  );
  await sleep(350);
  assert.equal(
    await target.evaluate(() => (window as unknown as { count: number }).count),
    2,
  );
  const observedConsole = await run(
    "var seen=''; await tab.playwright.on('console', async message => {seen=await message.text()}); await tab.playwright.evaluate(()=>console.warn('service-console-marker')); await new Promise(r=>setTimeout(r,100)); nodeRepl.write('E2E:'+JSON.stringify(seen))",
  );
  assert.equal(observedConsole.value(), "service-console-marker");
  const logged = (await value(
    "await tab.dev.logs({filter:'service-console-marker',levels:['warn'],limit:5})",
  )) as { level: string; message: string; timestamp: string }[];
  assert.equal(logged.at(-1)?.level, "warn");
  assert.ok(logged.at(-1)?.message.includes("service-console-marker"));
  assert.deepEqual(await value("await tab.dev.logs({limit:0})"), []);
  const snapshot = (await value("await tab.dom_cua.get_visible_dom()")) as {
    frames: { nodes: { node_id: string; name: string; tag: string }[] }[];
  };
  const nodes = snapshot.frames.flatMap((frame) => frame.nodes);
  assert.ok(nodes.some((node) => node.name === "Frame action"));
  const input = nodes.find(
    (node) => node.tag === "input" && node.name === "Name",
  );
  assert.ok(input);
  await run(
    `await tab.dom_cua.click({node_id:${JSON.stringify(input.node_id)}}); await tab.dom_cua.keypress({keys:['CMD','A']}); await tab.dom_cua.type({text:'DOM typed'})`,
  );
  assert.equal(await target.locator("#name").inputValue(), "DOM typed");
  await run("await tab.dom_cua.get_visible_dom()");
  const stale = await run(
    `await tab.dom_cua.click({node_id:${JSON.stringify(input.node_id)}})`,
    true,
  );
  assert.match(stale.text, /stale/);
  const fieldBounds = await target.locator("#name").boundingBox();
  assert.ok(fieldBounds);
  const point = { x: fieldBounds.x + 5, y: fieldBounds.y + 5 };
  const probed = (await value(
    `await tab.playwright.elementInfo(${JSON.stringify(point)})`,
  )) as { tagName: string }[];
  assert.ok(probed.some((item) => item.tagName === "input"));
  await run(
    `await nodeRepl.emitImage(tab.playwright.elementScreenshot(${JSON.stringify(point)}))`,
  );
  await run(
    "await tab.playwright.waitForLoadState({state:'domcontentloaded',timeoutMs:1000})",
  );
  const imageBounds = await target.locator("#image").boundingBox();
  assert.ok(imageBounds);
  const downloaded = await run(
    `await tab.cua.downloadMedia({x:${imageBounds.x + 5},y:${imageBounds.y + 5}})`,
  );
  const path = downloaded.text.match(/Saved media: (.*)/)?.[1];
  assert.ok(path);
  assert.ok(path.startsWith(directory));
  assert.deepEqual(await readFile(path), Buffer.from(png, "base64"));
  const openedDialog = await run(
    "await tab.playwright.getByRole('button',{name:'Prompt',exact:true}).click({noWaitAfter:true});",
    true,
  );
  assert.match(openedDialog.text, /dialog_pending/);
  assert.equal(await value("(await tab.getJsDialog()).type"), "prompt");
  await run(
    "var dialog = await tab.getJsDialog(); await dialog.accept('accepted through RPC')",
  );
  assert.equal(
    await target.locator("#answer").innerText(),
    "accepted through RPC",
  );
  assert.equal(await value("await tab.getJsDialog()"), null);
  const caps = (await value("await tab.capabilities.list()")) as {
    id: string;
  }[];
  assert.ok(caps.some((cap) => cap.id === "cdp"));
  const unsupported = await run("await tab.capabilities.get('unknown')", true);
  assert.match(unsupported.text, /Unsupported capability/);
  await run(
    "var cdp=await tab.capabilities.get('cdp'); var cursor=await cdp.readEvents(); await tab.playwright.evaluate(()=>console.info('event-cursor-marker'));",
  );
  const events = (await value(
    "await cdp.readEvents({afterSequence:cursor.cursor,methods:['Runtime.consoleAPICalled'],limit:20})",
  )) as { events: unknown[] };
  assert.ok(events.events.length);
  await run(
    "var viewport=await browser.capabilities.get('viewport'); await viewport.set({width:777,height:555})",
  );
  assert.equal(
    await value("await tab.playwright.evaluate(()=>innerWidth)"),
    777,
  );
  await run("await viewport.reset()");
  const history = (await value(
    `await browser.history({queries:['Portable browser'],from:${JSON.stringify(new Date(Date.now() - 120000).toISOString())},limit:20})`,
  )) as { url: string }[];
  assert.ok(history.some((entry) => entry.url === url));
  // Save and restore the actual system clipboard, even when a clipboard assertion fails.
  await run("var originalClipboard=await tab.clipboard.read()");
  try {
    await run("await tab.clipboard.writeText('clipboard unicode Ω🙂')");
    assert.equal(
      await value("await tab.clipboard.readText()"),
      "clipboard unicode Ω🙂",
    );
    await run(
      `await tab.clipboard.write([{entries:[{mimeType:'text/plain',text:'typed plain'},{mimeType:'text/html',text:'<b>typed bold</b>'},{mimeType:'image/png',base64:${JSON.stringify(png)}}]}])`,
    );
    const clip = (await value("await tab.clipboard.read()")) as {
      entries: { mimeType: string; text?: string; base64?: string }[];
    }[];
    assert.ok(
      clip[0].entries.some(
        (entry) =>
          entry.mimeType === "text/html" && entry.text?.includes("typed bold"),
      ),
    );
    assert.ok(
      clip[0].entries.some(
        (entry) => entry.mimeType === "image/png" && entry.base64,
      ),
    );
    const invalid = await run(
      "await tab.clipboard.write([{entries:[{mimeType:'image/png',base64:'invalid'}]}])",
      true,
    );
    assert.equal(invalid.result.isError, true);
    assert.equal(await value("await tab.clipboard.readText()"), "typed plain");
  } finally {
    await run(
      "if(originalClipboard.length) await tab.clipboard.write(originalClipboard); else await tab.clipboard.writeText('')",
    );
  }
  // Every clipboard request ran in a child of this checkout's LaunchServices-launched worker, so
  // macOS charges the pasteboard access to macOS Computer Use Worker, not to Chrome or the MCP host.
  const workerState = await queryWorker("permissions", socket);
  const clipboardIdentity = workerState.clipboardIdentity as {
    served: number;
    last: {
      workerPid: number;
      childPid: number;
      responsiblePid: number | null;
      bundleId: string;
    };
  };
  records.push({ clipboardIdentity, workerPid: workerState.pid });
  assert.ok(clipboardIdentity.served >= 7, JSON.stringify(clipboardIdentity));
  assert.equal(clipboardIdentity.last.workerPid, workerState.pid);
  assert.equal(
    clipboardIdentity.last.bundleId,
    "dev.novnski.macos-computer-use.worker",
  );
  assert.equal(clipboardIdentity.last.responsiblePid, workerState.pid);
  await run(
    "var temporary = await browser.tabs.new(); nodeRepl.write(temporary.id)",
  );
  await run("await temporary.close()");
  const image = await client.callTool({
    name: "js",
    arguments: { code: "await nodeRepl.emitImage(await tab.screenshot())" },
  });
  const shot = image.content.find((item) => item.type === "image") as
    | { data: string }
    | undefined;
  assert.ok(shot);
  await writeFile(
    resolve(directory, "surfaces.png"),
    Buffer.from(shot.data, "base64"),
  );
  await client.callTool({ name: "turn_ended", arguments: {} });
  outcome = "passed";
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  throw error;
} finally {
  await client.close().catch(() => {});
  await context.close();
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(socket, () => queryWorker("permissions", socket));
  await new Promise<void>((done) => server.close(() => done()));
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, failure, records }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory, failure }));
}
