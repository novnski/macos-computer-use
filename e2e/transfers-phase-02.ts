import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";

export async function phase2(suiteContext: {
  chromeApp: string;
  held: typeof import("./transfers.js").held;
  download: typeof import("./transfers.js").download;
  a: Client;
  b: Client;
  record: typeof import("./transfers.js").record;
  downloads: typeof import("./transfers.js").downloads;
  js: typeof import("./transfers.js").js;
  jsonOutput: typeof import("./transfers.js").jsonOutput;
  until: typeof import("./transfers.js").until;
  requests: typeof import("./transfers.js").requests;
  bind: (tab: string) => string;
  client: typeof import("./transfers.js").client;
  dir: typeof import("./transfers.js").dir;
  root: typeof import("./transfers.js").root;
  operatorFile: typeof import("./transfers.js").operatorFile;
  browserPid: number | undefined;
  browserDownloads: typeof import("./transfers.js").browserDownloads;
  aPage: import("/Volumes/iulianT7/macos-computer-use/node_modules/playwright-core/index").Page;
  passed: typeof import("./transfers.js").passed;
}) {
  const {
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
    operatorFile,
    browserDownloads,
    aPage,
  } = suiteContext;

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
  const tabOf = async (owner: Client) =>
    jsonOutput(
      (
        await js(
          owner,
          "nodeRepl.write(JSON.stringify({evidence:{tab:t.providerTabId}}));",
        )
      ).text,
    ).evidence.tab;
  const ownerTabs = { a: await tabOf(a), sameTab: await tabOf(sameTab) };
  const heldBefore = requests.get("/held") ?? 0;
  const ownedHeld = download(a, "Download held");
  void ownedHeld.catch(() => {});
  await until(
    async () => requests.get("/held") ?? 0,
    (count) => count > heldBefore,
  );
  // The owner's download cannot finish until it is released, so the second owner's attempt is
  // provably concurrent (the slow download finished first in the 2026-11-07 run). The fallback
  // release keeps the owner inside its lease if the second owner's call is held up behind it.
  const fallback = setTimeout(() => held.release(), 8000);
  const busyStarted = Date.now();
  const busy = await js(
    sameTab,
    "var armStarted=Date.now(); try { await t.playwright.waitForEvent('download',{timeout:1500}); } catch(error) { nodeRepl.write(JSON.stringify({evidence:{error:String(error),elapsedMs:Date.now()-armStarted}})); }",
  );
  const busyElapsedMs = Date.now() - busyStarted;
  clearTimeout(fallback);
  held.release();
  record("same-tab attempt while the owner's download is held", {
    ownerTabs,
    busyElapsedMs,
    reply: busy.text.slice(0, 600),
  });
  assert.match(busy.text, /download_busy/);
  await ownedHeld;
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
  // The native operator menu has its own suite; this asserts what Stop does to a transfer. The
  // legacy suite pressed "Stop using <browser>", so this is per-app Stop: Stop all pauses every
  // session until Resume (rust-operator-state), which no fresh task could show continuing past.
  const key = execFileSync(
    "/usr/bin/defaults",
    ["read", `${chromeApp}/Contents/Info`, "CFBundleIdentifier"],
    { encoding: "utf8" },
  ).trim();
  await writeFile(
    operatorFile,
    JSON.stringify({ action: "stop_target", key, name: "Chrome" }),
  );
  await until(
    async () => existsSync(operatorFile),
    (present) => !present,
  );
  record("operator Stop applied through the engine's operator command");
  const stopped = await stoppedWork;
  assert.ok(stopped.result.isError, stopped.text);
  assert.ok(!/execution timed out/.test(stopped.text), stopped.text);
  assert.deepEqual(await readdir(downloads), beforeStop);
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
  suiteContext.passed = true;
}
