import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";

export async function phase2(suiteContext: {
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
  control: typeof import("./transfers.js").control;
  browserPid: number | undefined;
  browserDownloads: typeof import("./transfers.js").browserDownloads;
  aPage: import("/Volumes/iulianT7/macos-computer-use/node_modules/playwright-core/index").Page;
  passed: typeof import("./transfers.js").passed;
}) {
  const {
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
    control,
    browserPid,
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
  suiteContext.passed = true;
}
