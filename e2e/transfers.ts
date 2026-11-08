// Repeat: bun run build && bun run e2e:transfers
// Managed headless Chromium, mock Keychain, fresh profile, real extension and MCP.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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
import { productAppPath } from "../scripts/product-entrypoints.js";
import { nativeHostManifest } from "./browser-harness.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { socketPath } from "./socket-dir.js";
import { phase1 } from "./transfers-phase-01.js";
import { phase2 } from "./transfers-phase-02.js";

export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const dir = resolve(root, `artifacts/transfers-${Date.now()}`);
export const downloads = resolve(dir, "collected");
export const browserDownloads = resolve(dir, "browser-downloads");
for (const path of [
  downloads,
  browserDownloads,
  resolve(dir, "profile/Default"),
  resolve(dir, "profile/NativeMessagingHosts"),
])
  await mkdir(path, { recursive: true });
const environment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const app = productAppPath(root, {
  ...process.env,
  MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
});
// The build no longer refreshes dist/extension, so a dist/ path would load a stale extension.
const extensionPath = resolve(app, "Contents/Resources/mcp/extension");
const privateDir = resolve(dir, "private");
const registry = resolve(privateDir, "registry");
await mkdir(registry, { recursive: true, mode: 0o700 });
await chmod(privateDir, 0o700);
const engineSocket = socketPath("transfers-engine.sock");
const engineReady = resolve(privateDir, "ready");
const engineStop = resolve(privateDir, "stop");
export const operatorFile = resolve(privateDir, "operator.json");
// The collector publishes only into an owner-private directory.
await chmod(downloads, 0o700);
const blockedSites = resolve(privateDir, "sites.txt");
await writeFile(blockedSites, "");
const engine = spawn(appBinary(root), ["--engine-host"], {
  env: privateEngineEnvironment(
    root,
    {
      ...environment(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_READY_FILE: engineReady,
      MACOS_COMPUTER_USE_STOP_FILE: engineStop,
      MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDir, "engine-trace.jsonl"),
    },
    "engine-host",
  ),
  stdio: "ignore",
});
for (let attempt = 0; !existsSync(engineReady); attempt++) {
  assert.ok(attempt < 1500 && engine.exitCode === null, "engine ready");
  await sleep(20);
}
export const records: { step: string; value?: unknown }[] = [];
export const record = (step: string, value?: unknown) => {
  records.push({ step, value });
  void appendFile(
    resolve(dir, "steps.jsonl"),
    `${JSON.stringify({ step, value })}\n`,
  );
};
export const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const bytes = Buffer.from(
  Array.from({ length: 1024 * 1024 + 37 }, (_, index) => (index * 17) % 256),
);
export const blobBytes = Buffer.from(
  Array.from({ length: 65539 }, (_, index) => (index * 23) % 256),
);
export const plainBytes = Buffer.from("Named by the download attribute\n");
export const uploadRows: {
  tab: string | null;
  files: { name: string; size: number; sha256: string }[];
}[] = [];
export const requests = new Map<string, number>();
// `/held` sends one chunk, then waits for the suite to release it (or for the client to leave), so
// a download is provably still in flight while another owner acts on the same tab.
let releaseHeld: (() => void) | undefined;
export const held = {
  release: () => {
    releaseHeld?.();
    releaseHeld = undefined;
  },
};
export const recordRequest = (key: string) =>
  requests.set(key, (requests.get(key) ?? 0) + 1);
export const server = createServer(async (request, response) => {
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
      "/held",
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
    if (url.pathname === "/held") {
      response.write(bytes.subarray(0, 32768));
      await new Promise<void>((done) => {
        releaseHeld = done;
        response.on("close", done);
      });
      if (!response.destroyed) response.end(bytes.subarray(32768));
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
  <a href="/file">Download file</a> <a href="/redirect">Download redirect</a> <a href="/slow">Download slow</a> <a href="/held">Download held</a> <a href="/partial">Download partial</a> <a href="/oversize">Download oversized</a> <a href="/hung">Download hung</a>
  <form method="POST" action="/post"><input type="hidden" name="token" value="${tab}"><button>Download POST</button></form>
  <button onclick="downloadBlob(false)">Download Blob</button><button onclick="downloadBlob(true)">Download detached Blob</button>
  <a href="/plain" download="attribute name.txt">Download attribute</a><a href="/unsafe">Download unsafe name</a>
  <script>uploads.onsubmit=async event=>{event.preventDefault(); const response=await fetch('/upload?tab=${tab}',{method:'POST',body:new FormData(uploads)}); uploaded.textContent=JSON.stringify(await response.json());};
  function downloadBlob(detached){const data=Uint8Array.from({length:65539},(_,i)=>i*23%256); const url=URL.createObjectURL(new Blob([data],{type:'application/octet-stream'})); const a=document.createElement('a'); a.href=url;a.download='generated blob.bin';if(!detached)document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),10000);}</script>`);
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
export const address = server.address();
assert.ok(address && typeof address !== "string");
export const origin = `http://127.0.0.1:${address.port}`;
export const manifest = await nativeHostManifest(root);
export const extensionId = new URL(manifest.allowed_origins[0]).host;
export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const launcher = resolve(dir, "host");
await writeFile(
  launcher,
  `#!/bin/sh\nexport MACOS_COMPUTER_USE_ENGINE_SOCKET=${quote(engineSocket)}\nexport MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR=${quote(registry)}\nexport MACOS_COMPUTER_USE_SENSITIVE_SITES=${quote(blockedSites)}\nexport MACOS_COMPUTER_USE_LOG_STDERR=0\nexport MACOS_COMPUTER_USE_TRACE_FILE=${quote(resolve(privateDir, "browser-trace.jsonl"))}\nexec ${quote(resolve(root, "dist/mcu-browser-host"))} "$@"\n`,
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
export const cache = resolve(homedir(), "Library/Caches/ms-playwright");
export const candidates = (await readdir(cache))
  .filter((name) => /^chromium-\d+$/.test(name))
  .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
export const chromeApp = resolve(
  cache,
  candidates[0],
  "chrome-mac-arm64/Google Chrome for Testing.app",
);
export const context = await chromium.launchPersistentContext(
  resolve(dir, "profile"),
  {
    // Policy finds an ordinary browser through AppKit, which never lists a headless one.
    headless: false,
    executablePath: resolve(
      chromeApp,
      "Contents/MacOS/Google Chrome for Testing",
    ),
    downloadsPath: browserDownloads,
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  },
);
export const clients: Client[] = [];
export let passed = false;
export async function client(label: string) {
  const result = new Client({ name: label, version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...environment(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registry,
      MACOS_COMPUTER_USE_DOWNLOAD_DIR: downloads,
      MACOS_COMPUTER_USE_ARTIFACT_DIR: resolve(privateDir, "artifacts"),
      MACOS_COMPUTER_USE_ISOLATED_ROOT: resolve(privateDir, "isolated"),
      MACOS_COMPUTER_USE_DIST_DIR: resolve(app, "Contents/MacOS"),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    void appendFile(resolve(dir, `${label}.stderr.log`), chunk);
  });
  await result.connect(transport);
  clients.push(result);
  return result;
}
export async function js(owner: Client, code: string, allowError = false) {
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
export async function until<T>(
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
export const jsonOutput = (text: string) =>
  JSON.parse(
    text
      .split("\n")
      .reverse()
      .find((line) => line.startsWith('{"evidence":')) ?? "{}",
  ) as { evidence: Record<string, unknown> };
export async function download(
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
  const { browserPid, aPage, a, b, bind } = await phase1({
    context,
    dir,
    record,
    extensionId,
    origin,
    until,
    client,
    js,
    digest,
    root,
    jsonOutput,
    bytes,
    uploadRows,
    download,
    plainBytes,
    requests,
    blobBytes,
  });
  await phase2({
    chromeApp,
    held,
    download,
    a,
    b,
    record,
    downloads,
    js,
    jsonOutput,
    until,
    requests,
    bind,
    client,
    dir,
    root,
    operatorFile,
    browserPid,
    browserDownloads,
    aPage,
    get passed() {
      return passed;
    },
    set passed(value) {
      passed = value;
    },
  });
} catch (error) {
  record("failure", String(error));
  process.exitCode = 1;
} finally {
  await Promise.all(clients.map((owner) => owner.close().catch(() => {})));
  await context.close();
  await writeFile(engineStop, "stop\n");
  for (let attempt = 0; engine.exitCode === null && attempt < 500; attempt++)
    await sleep(20);
  if (engine.exitCode !== 0) {
    engine.kill();
    record("engine stop", { exitCode: engine.exitCode });
    passed = false;
    process.exitCode = 1;
  }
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
