// Called last by rust-browser-api in the guest: the production assertion behind the "target-stop"
// row of contracts/verification/retained-suites.json. Stop applies to every session the engine knows at the
// moment it is pressed, so this runs after every other cell.
//
// Failure inventory, written before the cells: the operator's per-app Stop (stop_target with the
// browser's bundle ID) leaves a stopped owner's in-flight browser loop clicking; a second stopped
// owner can still act; Stop for the browser also blocks an unrelated session's native app; Stop
// pauses everything instead of one app; a session that starts after Stop cannot use the browser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Page } from "playwright-core";
import { resultText, type ToolResult } from "./rust-js-connection.js";

export async function targetStopScenario(input: {
  client: Client;
  page: Page;
  rootUrl: string;
  root: string;
  chromePath: string;
  operator: string;
  serverEnv: Record<string, string>;
  evidence: unknown[];
  findings: Record<string, unknown>;
}) {
  const { client, page, rootUrl, root, chromePath, operator, evidence } = input;
  const url = new URL("/?target-stop", rootUrl).href;
  await page.goto(url);
  await page.waitForSelector("#increment");
  const count = () =>
    page.evaluate(() => (window as unknown as { count: number }).count);
  const owned: Client[] = [];
  const connect = async (label: string) => {
    const owner = new Client({ name: label, version: "1" });
    await owner.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: input.serverEnv,
        stderr: "pipe",
      }),
    );
    owned.push(owner);
    return owner;
  };
  const js = async (owner: Client, code: string) => {
    const result = (await owner.callTool(
      { name: "js", arguments: { code, timeout_ms: 20000 } },
      { timeout: 30000 },
    )) as ToolResult;
    evidence.push({ targetStop: true, code, result });
    return result;
  };
  const bind = `var stopTab=await cua.getTab({url:${JSON.stringify(url)}});`;
  const click = "await stopTab.playwright.locator('#increment').click();";
  const app = chromePath.slice(0, chromePath.indexOf(".app/") + 4);
  const key = execFileSync(
    "/usr/bin/defaults",
    ["read", `${app}/Contents/Info`, "CFBundleIdentifier"],
    { encoding: "utf8" },
  ).trim();
  try {
    const second = await connect("target-stop-b");
    const native = await connect("target-stop-native");
    for (const owner of [client, second]) {
      const bound = await js(owner, bind + click);
      assert.ok(!bound.isError, resultText(bound));
    }
    assert.equal(await count(), 2, "both browser owners acted before Stop");
    const observed = await native.callTool({
      name: "macos_observe",
      arguments: { app: "com.apple.finder" },
    });
    assert.ok(!observed.isError, "the unrelated native session works");
    // Owner A's loop is in flight when Stop is pressed.
    const inflight = js(
      client,
      `for(let i=0;i<60;i++){${click}await new Promise(r=>setTimeout(r,100));}`,
    );
    for (let i = 0; i < 100 && (await count()) < 5; i++) await Bun.sleep(50);
    assert.ok((await count()) >= 5, "owner A's loop was clicking");
    await writeFile(
      operator,
      JSON.stringify({ action: "stop_target", key, name: "Chrome" }),
    );
    const stopped = await inflight;
    const atStop = await count();
    await Bun.sleep(1000);
    input.findings.targetStop = {
      key,
      clicksBeforeStop: atStop,
      inflight: resultText(stopped).slice(0, 400),
    };
    assert.equal(stopped.isError, true, "Stop ended owner A's browser loop");
    assert.equal(await count(), atStop, "no click lands after Stop");
    const refused = await js(second, click);
    assert.equal(refused.isError, true, "Stop refuses the second owner");
    assert.match(resultText(refused), /stopped_by_user|closed|unavailable/i);
    assert.equal(await count(), atStop, "the refused owner delivered nothing");
    const after = await native.callTool({
      name: "macos_observe",
      arguments: { app: "com.apple.finder" },
    });
    assert.ok(!after.isError, "Stop for the browser leaves other apps usable");
    // A session that starts after Stop is not one of the stopped owners.
    const fresh = await connect("target-stop-new");
    const used = await js(fresh, bind + click);
    assert.ok(!used.isError, resultText(used));
    assert.equal(
      await count(),
      atStop + 1,
      "a new session can use the browser",
    );
    const still = await js(second, click);
    assert.equal(still.isError, true, "stopped owners stay blocked");
    assert.equal(await count(), atStop + 1);
  } finally {
    await Promise.all(owned.map((owner) => owner.close().catch(() => {})));
  }
}
