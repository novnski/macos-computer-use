// Real Chromium/native MCP resize safety; this is imported only by the VM-only browser suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Client } from "@modelcontextprotocol/client";
import type { BrowserContext } from "playwright-core";
import { eventually } from "./rust-action-settle-helpers.js";
import { resultText } from "./rust-js-connection.js";

type Envelope = {
  ok?: boolean;
  error?: { code?: string; message?: string };
  data?: {
    observationId?: string;
    truncated?: boolean;
    truncatedByTime?: boolean;
    appUnresponsive?: unknown;
    hardwarePointer?: unknown;
    frontmostPid?: number;
    elements?: {
      elementId?: string;
      role?: string;
      title?: string;
      description?: string;
    }[];
    steps?: { status?: string; dispatched?: boolean }[];
  };
};

const AX_LAYOUT_SETTLE_MS = 300;

export async function browserNativeBatchResize(context: {
  browser: BrowserContext;
  client: Client;
  chromePath: string;
  profile: string;
  evidence: unknown[];
}) {
  const { browser, client, chromePath, profile, evidence } = context;
  const processes = execFileSync("/bin/ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(
      (line) =>
        line.includes(chromePath) &&
        line.includes(profile) &&
        !line.includes(" --type="),
    );
  assert.equal(
    processes.length,
    1,
    "identify exactly one Chrome main process for this profile",
  );
  assert.ok(processes[0].includes("--use-mock-keychain"));
  assert.ok(processes[0].includes("--password-store=basic"));
  const pid = Number(processes[0].trim().match(/^\d+/)?.[0]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  async function native(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Envelope> {
    const result = await client.callTool(
      { name, arguments: args },
      { timeout: 30_000 },
    );
    evidence.push({
      scenario: "browser-native-batch-resize",
      name,
      args,
      result,
    });
    return (result.structuredContent ??
      JSON.parse(resultText(result))) as Envelope;
  }
  const page = await browser.newPage();
  try {
    await page.setContent(`<!doctype html><title>Native batch resize fixture</title>
      <style>body{margin:24px}#target{display:block;width:100px;height:50px}</style>
      <button id="target" aria-label="Native resize target">Native resize target</button>
      <output id="status">0</output><script>
      window.resizeEvents=[];
      const button=document.getElementById('target');
      for (const kind of ['mousedown','mouseup','click']) button.addEventListener(kind,e=>{
        window.resizeEvents.push({kind,offsetX:e.offsetX,offsetY:e.offsetY});
        if(kind==='click') document.getElementById('status').textContent=String(window.resizeEvents.filter(x=>x.kind==='click').length);
      });
      </script>`);
    await page.bringToFront();
    const target = page.locator("#target");
    await target.waitFor();
    const before = await target.boundingBox();
    assert.ok(before);
    // bringToFront returns before macOS finishes activating Chrome. The baseline must not
    // catch that late change and blame it on the batch below.
    await Bun.sleep(AX_LAYOUT_SETTLE_MS);
    const permissionsBefore = await native("macos_permissions", {});
    assert.ok(permissionsBefore.ok && permissionsBefore.data?.hardwarePointer);
    const observation = await eventually(
      async () =>
        native("macos_observe", {
          app: String(pid),
          format: "json",
          limit: 2000,
          depth: 30,
        }),
      (reply) =>
        !!reply.ok &&
        !!reply.data?.elements?.some(
          (row) =>
            row.role === "AXButton" &&
            (row.title === "Native resize target" ||
              row.description === "Native resize target"),
        ),
      "Chrome published the native accessibility target",
      10_000,
    );
    assert.ok(observation?.ok && observation.data?.observationId);
    assert.equal(observation.data.truncated, false);
    assert.ok(
      !observation.data.truncatedByTime && !observation.data.appUnresponsive,
    );
    const matches =
      observation.data.elements?.filter(
        (row) =>
          row.role === "AXButton" &&
          (row.title === "Native resize target" ||
            row.description === "Native resize target"),
      ) ?? [];
    assert.equal(matches.length, 1);
    assert.ok(matches[0].elementId);
    await target.evaluate((button) => {
      (button as HTMLElement).style.width = "200px";
    });
    const after = await target.boundingBox();
    assert.ok(after);
    assert.ok(
      Math.abs(after.x - before.x) <= 1 && Math.abs(after.y - before.y) <= 1,
    );
    assert.ok(after.width > before.width + 90);
    // Chrome publishes layout to its AX tree asynchronously. Without this bound the live frame
    // can still be the old one, which tests Chrome's latency instead of the new-center contract.
    await Bun.sleep(AX_LAYOUT_SETTLE_MS);
    // Nonzero hold selects the native pointer route instead of AXPress. One request only.
    const action = await native("macos_batch", {
      app: String(pid),
      observationId: observation.data.observationId,
      steps: [
        { type: "click", elementId: matches[0].elementId, durationMs: 80 },
      ],
    });
    assert.equal(action.ok, true, JSON.stringify(action.error));
    assert.equal(action.data?.steps?.[0]?.status, "dispatched");
    const readEvents = () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              resizeEvents: {
                kind: string;
                offsetX: number;
                offsetY: number;
              }[];
            }
          ).resizeEvents,
      );
    // The reply can beat the renderer. Wait for the click, then count later, so that a
    // duplicate delivered after the first click still fails the exact counts below.
    await eventually(
      readEvents,
      (rows) => rows.some((row) => row.kind === "click"),
      "the page received the native click",
      3_000,
    );
    await Bun.sleep(AX_LAYOUT_SETTLE_MS);
    const events = await readEvents();
    const downs = events.filter((event) => event.kind === "mousedown");
    assert.equal(downs.length, 1, "exactly one physical-route mouse down");
    assert.equal(events.filter((event) => event.kind === "mouseup").length, 1);
    assert.equal(events.filter((event) => event.kind === "click").length, 1);
    assert.ok(
      Math.abs(downs[0].offsetX - after.width / 2) <= 5,
      "click uses the new width's center",
    );
    assert.ok(Math.abs(downs[0].offsetY - after.height / 2) <= 5);
    assert.equal(await page.locator("#status").innerText(), "1");
    const permissionsAfter = await native("macos_permissions", {});
    assert.ok(permissionsAfter.ok);
    assert.deepEqual(
      permissionsAfter.data?.hardwarePointer,
      permissionsBefore.data.hardwarePointer,
    );
    assert.equal(
      permissionsAfter.data?.frontmostPid,
      permissionsBefore.data.frontmostPid,
    );
    evidence.push({
      scenario: "browser-native-batch-resize-fixture",
      pid,
      before,
      after,
      events,
    });
  } finally {
    const finalFixture = await page
      .evaluate(() => ({
        events: (window as unknown as { resizeEvents?: unknown }).resizeEvents,
        status: document.querySelector("#status")?.textContent,
      }))
      .catch(() => null);
    evidence.push({
      scenario: "browser-native-batch-resize-final-readback",
      pid,
      finalFixture,
    });
    await page.close().catch(() => {});
  }
}
