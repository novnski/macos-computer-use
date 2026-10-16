// Repeat: bun run build && bun run e2e:transfers
// Managed headless Chromium, mock Keychain, fresh profile, real extension and MCP.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  chmod,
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
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dir = resolve(root, `artifacts/transfers-${Date.now()}`);
const downloads = resolve(dir, "collected");
const browserDownloads = resolve(dir, "browser-downloads");
for (const path of [
  downloads,
  browserDownloads,
  resolve(dir, "profile/Default"),
  resolve(dir, "profile/NativeMessagingHosts"),
])
  await mkdir(path, { recursive: true });
process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR = downloads;
const { NativeWorker } = await import("../src/native.js");
const control = new NativeWorker();
const records: { step: string; value?: unknown }[] = [];
const record = (step: string, value?: unknown) => {
  records.push({ step, value });
  void appendFile(
    resolve(dir, "steps.jsonl"),
    `${JSON.stringify({ step, value })}\n`,
  );
};
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const bytes = Buffer.from(
  Array.from({ length: 1024 * 1024 + 37 }, (_, index) => (index * 17) % 256),
);
const blobBytes = Buffer.from(
  Array.from({ length: 65539 }, (_, index) => (index * 23) % 256),
);
const plainBytes = Buffer.from("Named by the download attribute\n");
const uploadRows: {
  tab: string | null;
  files: { name: string; size: number; sha256: string }[];
}[] = [];
const requests = new Map<string, number>();
const recordRequest = (key: string) =>
  requests.set(key, (requests.get(key) ?? 0) + 1);
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  recordRequest(url.pathname);
  if (url.pathname === "/plain") {
    response.setHeader("Content-Type", "text/plain");
    response.end(plainBytes);
    return;
  }
  if (url.pathname === "/upload") {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const form = await new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": String(request.headers["content-type"]) },
      body: Buffer.concat(chunks),
    }).formData();
    const files = await Promise.all(
      form
        .getAll("files")
        .filter((item): item is File => typeof item !== "string")
        .map(async (file) => ({
          name: file.name,
          size: file.size,
          sha256: digest(new Uint8Array(await file.arrayBuffer())),
        })),
    );
    uploadRows.push({ tab: url.searchParams.get("tab"), files });
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ files }));
    return;
  }
  if (url.pathname === "/redirect") {
    response.writeHead(302, { Location: "/file?kind=redirect" });
    response.end();
    return;
  }
  if (
    [
      "/file",
      "/slow",
      "/partial",
      "/oversize",
      "/hung",
      "/unsafe",
      "/post",
    ].includes(url.pathname)
  ) {
    if (url.pathname === "/post") {
      const chunks: Buffer[] = [];
      for await (const part of request) chunks.push(Buffer.from(part));
      const key = `post:${Buffer.concat(chunks).toString()}`;
      recordRequest(key);
      if (
        request.method !== "POST" ||
        !request.headers.cookie?.includes("fixture_session=private") ||
        requests.get(key) !== 1
      ) {
        response.writeHead(409);
        response.end("Invalid or repeated mutation");
        return;
      }
    }
    response.setHeader("Content-Type", "application/octet-stream");
    response.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent('résumé "quoted".bin')}`,
    );
    if (url.pathname === "/unsafe")
      response.setHeader(
        "Content-Disposition",
        'attachment; filename="../../outside.bin"',
      );
    response.on("close", () => recordRequest(`${url.pathname}:closed`));
    response.setHeader(
      "Content-Length",
      url.pathname === "/oversize" ? 64 * 1024 * 1024 + 1 : bytes.length,
    );
    if (url.pathname === "/oversize") {
      response.write(bytes.subarray(0, 4096));
      return;
    }
    if (url.pathname === "/hung") {
      response.write(Buffer.from([1]));
      return;
    }
    if (url.pathname === "/partial") {
      response.write(bytes.subarray(0, 4096));
      setTimeout(() => response.destroy(), 100);
      return;
    }
    if (url.pathname === "/slow") {
      let offset = 0;
      const timer = setInterval(() => {
        const next = Math.min(offset + 32768, bytes.length);
        response.write(bytes.subarray(offset, next));
        offset = next;
        if (offset === bytes.length) {
          clearInterval(timer);
          response.end();
        }
      }, 80);
      response.on("close", () => clearInterval(timer));
      return;
    }
    response.end(bytes);
    return;
  }
  const tab = url.pathname.split("/").at(-1) ?? "a";
  response.setHeader("Content-Type", "text/html");
  response.setHeader(
    "Set-Cookie",
    "fixture_session=private; HttpOnly; SameSite=Lax; Path=/",
  );
  response.end(`<!doctype html><title>Transfer fixture ${tab}</title><h1>Transfer fixture ${tab}</h1>
  <form id="uploads"><input type="file" id="files" name="files" multiple aria-label="Files"><button type="button" onclick="files.click()">Choose files</button><button>Upload files</button></form><output id="uploaded">Ready</output>
  <a href="/file">Download file</a> <a href="/redirect">Download redirect</a> <a href="/slow">Download slow</a> <a href="/partial">Download partial</a> <a href="/oversize">Download oversized</a> <a href="/hung">Download hung</a>
  <form method="POST" action="/post"><input type="hidden" name="token" value="${tab}"><button>Download POST</button></form>
  <button onclick="downloadBlob(false)">Download Blob</button><button onclick="downloadBlob(true)">Download detached Blob</button>
  <a href="/plain" download="attribute name.txt">Download attribute</a><a href="/unsafe">Download unsafe name</a>
  <script>uploads.onsubmit=async event=>{event.preventDefault(); const response=await fetch('/upload?tab=${tab}',{method:'POST',body:new FormData(uploads)}); uploaded.textContent=JSON.stringify(await response.json());};
  function downloadBlob(detached){const data=Uint8Array.from({length:65539},(_,i)=>i*23%256); const url=URL.createObjectURL(new Blob([data],{type:'application/octet-stream'})); const a=document.createElement('a'); a.href=url;a.download='generated blob.bin';if(!detached)document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),10000);}</script>`);
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
assert.ok(address && typeof address !== "string");
const origin = `http://127.0.0.1:${address.port}`;
const manifest = JSON.parse(
  await readFile(
    resolve(
      homedir(),
      "Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
    ),
    "utf8",
  ),
);
const extensionId = new URL(manifest.allowed_origins[0]).host;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const launcher = resolve(dir, "host");
await writeFile(
  launcher,
  `#!/bin/sh\nexport MACOS_COMPUTER_USE_SOCKET_PATH=${quote(process.env.MACOS_COMPUTER_USE_SOCKET_PATH)}\nexport MACOS_COMPUTER_USE_APP_PATH=${quote(process.env.MACOS_COMPUTER_USE_APP_PATH)}\nexec ${quote(process.execPath)} ${quote(resolve(root, "dist/browser-host.js"))} "$@"\n`,
);
await chmod(launcher, 0o700);
await writeFile(
  resolve(
    dir,
    "profile/NativeMessagingHosts/dev.novnski.macos_computer_use.json",
  ),
  JSON.stringify({ ...manifest, path: launcher }),
);
await writeFile(
  resolve(dir, "profile/Default/Preferences"),
  JSON.stringify({
    download: {
      default_directory: browserDownloads,
      prompt_for_download: false,
    },
  }),
);
const cache = resolve(homedir(), "Library/Caches/ms-playwright");
const candidates = (await readdir(cache))
  .filter((name) => /^chromium-\d+$/.test(name))
  .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
const context = await chromium.launchPersistentContext(
  resolve(dir, "profile"),
  {
    headless: true,
    executablePath: resolve(
      cache,
      candidates[0],
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ),
    downloadsPath: browserDownloads,
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${resolve(root, "dist/extension")}`,
      `--load-extension=${resolve(root, "dist/extension")}`,
    ],
  },
);
const clients: Client[] = [];
let passed = false;
async function client(label: string) {
  const result = new Client({ name: label, version: "1" });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    void appendFile(resolve(dir, `${label}.stderr.log`), chunk);
  });
  await result.connect(transport);
  clients.push(result);
  return result;
}
async function js(owner: Client, code: string, allowError = false) {
  const result = await owner.callTool({
    name: "js",
    arguments: { code, timeout_ms: 30000 },
  });
  const text = (result.content as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
  if (!allowError) assert.ok(!result.isError, text);
  return { result, text };
}
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  timeout = 5000,
) {
  const end = Date.now() + timeout;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < end, "Timed out waiting for browser evidence");
    await sleep(40);
  }
}
const jsonOutput = (text: string) =>
  JSON.parse(
    text
      .split("\n")
      .reverse()
      .find((line) => line.startsWith('{"evidence":')) ?? "{}",
  ) as { evidence: Record<string, unknown> };
async function download(
  owner: Client,
  name: string,
  expected = bytes,
  role = "link",
) {
  const reply = await js(
    owner,
    `var next=t.playwright.waitForEvent('download',{timeout:10000}); await t.playwright.getByRole(${JSON.stringify(role)},{name:${JSON.stringify(name)},exact:true}).click(); var got=await next; nodeRepl.write(JSON.stringify({evidence:{path:await got.path(),filename:got.suggestedFilename(),url:got.url(),failure:await got.failure()}}));`,
  );
  const data = jsonOutput(reply.text).evidence;
  assert.equal(typeof data.filename, "string");
  assert.equal(typeof data.url, "string");
  assert.ok(String(data.path).startsWith(`${downloads}/`));
  assert.equal(digest(await readFile(String(data.path))), digest(expected));
  assert.equal(data.failure, null);
  record(name, { ...data, bytes: expected.length, sha256: digest(expected) });
  return data;
}
try {
  const browser = context.browser();
  assert.ok(browser);
  const setup = await browser.newBrowserCDPSession();
  const processes = await setup.send("SystemInfo.getProcessInfo");
  const browserPid = processes.processInfo.find(
    (row) => row.type === "browser",
  )?.id;
  assert.ok(browserPid);
  const command = execFileSync(
    "ps",
    ["-p", String(browserPid), "-o", "command="],
    { encoding: "utf8" },
  );
  assert.ok(
    command.includes("--use-mock-keychain") &&
      command.includes("--password-store=basic") &&
      command.includes(resolve(dir, "profile")),
  );
  record(
    "isolated managed browser uses mock Keychain and basic test password store",
    { browserPid, headless: true, profile: resolve(dir, "profile") },
  );
  // Playwright configures downloads when launching. Restore defaults only in this isolated test
  // browser so the product cannot pass accidentally through the test controller's download setup.
  await setup.send("Browser.setDownloadBehavior", {
    behavior: "default",
    eventsEnabled: false,
  });
  await setup.detach();
  const workerUrl = `chrome-extension://${extensionId}/background.js`;
  const extension =
    context.serviceWorkers().find((worker) => worker.url() === workerUrl) ??
    (await context.waitForEvent("serviceworker", {
      predicate: (worker) => worker.url() === workerUrl,
    }));
  const aPage = await context.newPage();
  await aPage.goto(`${origin}/target/a`);
  const bPage = await context.newPage();
  await bPage.goto(`${origin}/target/b`);
  const userPage = await context.newPage();
  await userPage.goto(`${origin}/target/user`);
  const instance = await extension.evaluate(async () =>
    String((await chrome.storage.local.get("instanceId")).instanceId),
  );
  const { BrowserAPI } = await import("../src/browser.js");
  const discovery = new BrowserAPI(() => {});
  await until(
    () => discovery.listBrowsers({ emit: false }),
    (items) => items.some((item) => item.id === instance),
    15000,
  );
  const a = await client("transfer-a");
  const b = await client("transfer-b");
  const bind = (tab: string) =>
    `var t=await cua.getTab({url:${JSON.stringify(`${origin}/target/${tab}`)}},{browser:${JSON.stringify(instance)}});`;
  await js(a, bind("a"));
  await js(b, bind("b"));
  record("two independent MCP owners connected through the real extension");
  record(
    "runtime bundle hashes",
    Object.fromEntries(
      await Promise.all(
        [
          "server.js",
          "service-worker.js",
          "browser-host.js",
          "extension/background.js",
        ].map(async (name) => [
          name,
          digest(await readFile(resolve(root, "dist", name))),
        ]),
      ),
    ),
  );
  const nullReply = await js(
    a,
    "await t.playwright.exposeBinding('bridgeNull',()=>null); nodeRepl.write(JSON.stringify({evidence:{direct:await t.playwright.evaluate(()=>null),callback:await t.playwright.evaluate(()=>globalThis.bridgeNull())}}));",
  );
  assert.deepEqual(jsonOutput(nullReply.text).evidence, {
    direct: null,
    callback: null,
  });
  record("explicit null survives browser results and callbacks");
  const fileA = resolve(dir, 'first "quoted" ü.txt');
  const fileB = resolve(dir, "large binary.bin");
  const uploadA = Buffer.from("Upload Unicode: șț 日本語\n");
  const uploadB = Buffer.concat([bytes, bytes, bytes]);
  await writeFile(fileA, uploadA);
  await writeFile(fileB, uploadB);
  await js(
    a,
    `var choose=t.playwright.waitForEvent('filechooser'); await t.playwright.getByRole('button',{name:'Choose files',exact:true}).click(); var chooser=await choose; nodeRepl.write(JSON.stringify({evidence:{multiple:chooser.isMultiple()}})); await chooser.setFiles(${JSON.stringify([fileA, fileB])}); await t.playwright.getByRole('button',{name:'Upload files',exact:true}).click();`,
  );
  await until(
    async () => uploadRows,
    (rows) => rows.length === 1,
  );
  assert.deepEqual(uploadRows[0]?.files, [
    {
      name: fileA.split("/").at(-1),
      size: uploadA.length,
      sha256: digest(uploadA),
    },
    {
      name: fileB.split("/").at(-1),
      size: uploadB.length,
      sha256: digest(uploadB),
    },
  ]);
  record(
    "real multipart upload preserves Unicode names and large binary bytes",
    uploadRows[0],
  );
  await js(
    a,
    "await t.playwright.getByLabel('Files',{exact:true}).setInputFiles([]);",
  );
  assert.equal(
    await aPage
      .locator("#files")
      .evaluate((input: HTMLInputElement) => input.files?.length),
    0,
  );
  record("file selection cleared without a native dialog");
  await js(
    a,
    `await t.playwright.goto(${JSON.stringify(`${origin}/target/a`)}); try { await chooser.setFiles(${JSON.stringify(fileA)}); throw Error('stale chooser accepted'); } catch(error) { if(String(error).includes('stale chooser accepted')) throw error; nodeRepl.write('stale chooser refused'); }`,
  );
  record("stale file chooser refused after navigation");
  await download(a, "Download file");
  const copy = resolve(dir, "saved copy.bin");
  await js(a, `await got.saveAs(${JSON.stringify(copy)});`);
  assert.equal(digest(await readFile(copy)), digest(bytes));
  record("Download.saveAs preserves verified bytes", copy);
  await download(a, "Download redirect");
  const named = await download(a, "Download attribute", plainBytes);
  assert.equal(named.filename, "attribute name.txt");
  const sanitized = await download(a, "Download unsafe name");
  assert.ok(!String(sanitized.filename).includes("/"));
  await download(a, "Download POST", bytes, "button");
  assert.equal(requests.get("post:token=a"), 1);
  record("authenticated POST downloaded once without re-fetch");
  await aPage.evaluate(() => {
    const state = globalThis as unknown as {
      anchorCalls: number;
      testClick: typeof HTMLAnchorElement.prototype.click;
      previousClick: typeof HTMLAnchorElement.prototype.click;
      previousDescriptor?: PropertyDescriptor;
    };
    state.anchorCalls = 0;
    state.previousClick = HTMLAnchorElement.prototype.click;
    state.previousDescriptor = Object.getOwnPropertyDescriptor(
      HTMLAnchorElement.prototype,
      "click",
    );
    state.testClick = function (this: HTMLAnchorElement) {
      state.anchorCalls++;
      state.previousClick.call(this);
    };
    Object.defineProperty(HTMLAnchorElement.prototype, "click", {
      configurable: true,
      writable: true,
      value: state.testClick,
    });
  });
  await download(a, "Download Blob", blobBytes, "button");
  await download(a, "Download detached Blob", blobBytes, "button");
  const restoredClick = await aPage.evaluate(() => {
    const state = globalThis as unknown as {
      anchorCalls: number;
      testClick: typeof HTMLAnchorElement.prototype.click;
      previousDescriptor?: PropertyDescriptor;
    };
    const result = {
      exactImplementation:
        HTMLAnchorElement.prototype.click === state.testClick,
      calls: state.anchorCalls,
    };
    if (state.previousDescriptor)
      Object.defineProperty(
        HTMLAnchorElement.prototype,
        "click",
        state.previousDescriptor,
      );
    else Reflect.deleteProperty(HTMLAnchorElement.prototype, "click");
    return result;
  });
  assert.deepEqual(restoredClick, { exactImplementation: true, calls: 2 });
  record(
    "temporary Blob hook delegates once and restores the page's own click implementation",
    restoredClick,
  );
  await Promise.all([
    download(a, "Download file"),
    download(b, "Download file"),
  ]);
  record(
    "identical download URLs stay isolated across independent task owners",
  );
  for (const name of [
    "Download partial",
    "Download oversized",
    "Download hung",
  ]) {
    const started = Date.now();
    const before = await readdir(downloads);
    const reply = await js(
      a,
      `var waiting=t.playwright.waitForEvent('download',{timeout:3000}).then(()=>({ok:true}),error=>({error:String(error)})); await t.playwright.getByRole('link',{name:${JSON.stringify(name)},exact:true}).click(); nodeRepl.write(JSON.stringify({evidence:await waiting}));`,
    );
    assert.ok(jsonOutput(reply.text).evidence.error, reply.text);
    assert.match(
      String(jsonOutput(reply.text).evidence.error),
      name === "Download partial"
        ? /download_incomplete/
        : name === "Download oversized"
          ? /download_too_large/
          : /download_timeout/,
    );
    assert.ok(
      Date.now() - started < 8000,
      "failed transfer must settle within its bounded deadline",
    );
    assert.deepEqual(await readdir(downloads), before);
    record(
      `${name} refused without publishing a partial file`,
      jsonOutput(reply.text).evidence,
    );
  }
  await until(
    async () => requests.get("/hung:closed") ?? 0,
    (count) => count === 1,
  );
  record("timed-out unresponsive navigation is stopped in the owned tab");
  const beforeTimeout = await readdir(downloads);
  const timeout = await js(
    a,
    "try { await t.playwright.waitForEvent('download',{timeout:250}); throw Error('unexpected download'); } catch(error) {nodeRepl.write(JSON.stringify({evidence:{error:String(error)}}));}",
  );
  assert.match(timeout.text, /download_timeout/);
  assert.deepEqual(await readdir(downloads), beforeTimeout);
  await download(a, "Download file");
  record("timeout releases interception and next download succeeds");
  const beforeReset = await readdir(downloads);
  const slowBefore = requests.get("/slow") ?? 0;
  const pending = js(
    a,
    "var pending=t.playwright.waitForEvent('download',{timeout:10000}); await t.playwright.getByRole('link',{name:'Download slow',exact:true}).click(); await pending;",
    true,
  );
  void pending.catch(() => {});
  await until(
    async () => requests.get("/slow") ?? 0,
    (value) => value > slowBefore,
  );
  await sleep(150);
  await a.callTool({ name: "js_reset", arguments: {} });
  await pending;
  assert.deepEqual(await readdir(downloads), beforeReset);
  await js(a, bind("a"));
  await download(a, "Download file");
  record(
    "reset cancels the in-flight download, publishes nothing and permits a fresh owner",
  );
  await js(a, "await t.playwright.route('**/*', route=>route.continue());");
  const conflict = await js(
    a,
    "try { await t.playwright.waitForEvent('download',{timeout:2000}); } catch(error) {nodeRepl.write(JSON.stringify({evidence:{error:String(error)}}));}",
  );
  assert.match(conflict.text, /download_route_conflict/);
  await js(a, "await t.playwright.unrouteAll();");
  await download(a, "Download file");
  record("existing request routes are preserved and conflicts are explicit");
  const sameTab = await client("transfer-same-tab");
  await js(sameTab, bind("a"));
  const busyBefore = requests.get("/slow") ?? 0;
  const ownedSlow = download(a, "Download slow");
  void ownedSlow.catch(() => {});
  await until(
    async () => requests.get("/slow") ?? 0,
    (count) => count > busyBefore,
  );
  const busy = await js(
    sameTab,
    "try { await t.playwright.waitForEvent('download',{timeout:1500}); } catch(error) { nodeRepl.write(JSON.stringify({evidence:{error:String(error)}})); }",
  );
  assert.match(busy.text, /download_busy/);
  await ownedSlow;
  await sameTab.close();
  record("a second owner cannot collect or cancel the first owner's download");

  const disconnected = await client("transfer-disconnect");
  await js(disconnected, bind("b"));
  const beforeDisconnect = await readdir(downloads);
  const disconnectBefore = requests.get("/slow") ?? 0;
  const disconnectedWork = js(
    disconnected,
    "var next=t.playwright.waitForEvent('download',{timeout:10000}); await t.playwright.getByRole('link',{name:'Download slow',exact:true}).click(); await next;",
    true,
  ).catch((error) => ({ error: String(error) }));
  await until(
    async () => requests.get("/slow") ?? 0,
    (count) => count > disconnectBefore,
  );
  await disconnected.close();
  await disconnectedWork;
  await until(
    async () => requests.get("/slow:closed") ?? 0,
    (count) => count === requests.get("/slow"),
  );
  assert.deepEqual(await readdir(downloads), beforeDisconnect);
  await download(b, "Download file");
  record(
    "MCP disconnect cancels its transfer and preserves another owner of the tab",
  );

  const menu = resolve(dir, "menu");
  execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menu], {
    cwd: root,
    stdio: "pipe",
  });
  const permissions = await control.request("permissions");
  const stopBefore = requests.get("/slow") ?? 0;
  const beforeStop = await readdir(downloads);
  const stoppedWork = js(
    a,
    "var next=t.playwright.waitForEvent('download',{timeout:10000}); await t.playwright.getByRole('link',{name:'Download slow',exact:true}).click(); await next;",
    true,
  );
  void stoppedWork.catch(() => {});
  await until(
    async () => requests.get("/slow") ?? 0,
    (count) => count > stopBefore,
  );
  const feedback = await control.request("feedback");
  const target = (
    feedback.targets as {
      key: string;
      name: string;
      kind: string;
      pids?: number[];
      pid?: number;
      taskIds: string[];
    }[]
  ).find(
    (row) =>
      row.kind === "browser" && (row.pids ?? [row.pid]).includes(browserPid),
  );
  assert.ok(target, JSON.stringify(feedback));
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
  record("operator pressed the actual worker Stop menu", menuResult);
  const stopped = await stoppedWork;
  assert.ok(stopped.result.isError, stopped.text);
  assert.ok(!/execution timed out/.test(stopped.text), stopped.text);
  assert.deepEqual(await readdir(downloads), beforeStop);
  const stoppedState = await control.request("feedback");
  assert.ok(
    (stoppedState.stoppedTargets as { key: string }[]).some(
      (row) => row.key === target.key,
    ),
  );
  record(
    "Stop cancels the in-flight transfer without publishing bytes",
    stopped.text,
  );
  const fresh = await client("transfer-after-stop");
  await js(fresh, bind("a"));
  await download(fresh, "Download file");
  record("fresh task can download after prior owners were stopped");
  assert.deepEqual(
    await readdir(browserDownloads),
    [],
    "collector never writes into browser-wide downloads",
  );
  await aPage.screenshot({ path: resolve(dir, "fixture-final.png") });
  record("browser-wide download directory remains untouched");
  passed = true;
} catch (error) {
  record("failure", String(error));
  process.exitCode = 1;
} finally {
  await Promise.all(clients.map((owner) => owner.close().catch(() => {})));
  await context.close();
  await control
    .request("shutdown_if_idle")
    .catch((error) => record("shutdown", String(error)));
  control.close();
  server.closeAllConnections();
  server.close();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        passed,
        observedAt: new Date().toISOString(),
        records,
        requests: Object.fromEntries(requests),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed,
      steps: records.length,
      artifact: resolve(dir, "result.json"),
    }),
  );
}
