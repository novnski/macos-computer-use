// Real extension → Rust native host → engine/MCP services. Called by the VM-only browser API suite.
// Failure inventory: docs/research-map/evidence/browser-services-failure-modes.txt.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { BrowserContext, Page } from "playwright-core";
import { eventually } from "./rust-action-settle-helpers";
import { verifyBrowserOwnerCrash } from "./rust-browser-profile-lifecycle";
import {
  verifyCopiedRecording,
  verifyHelperRestart,
  verifyRecordingTimeline,
  verifyTraceCaps,
} from "./rust-browser-service-retained";
import { cellJson } from "./rust-js-connection";

type Result = Awaited<ReturnType<Client["callTool"]>>;
type Harness = {
  cell: (code: string, error?: RegExp) => Promise<Result>;
  page: Page;
  context: BrowserContext;
  client: Client;
  url: string;
  registry: string;
  artifact: string;
  isolatedRoot: string;
  root: string;
  serverEnv: Record<string, string>;
};
const parsed = cellJson;
export async function verifyRustBrowserServices(h: Harness) {
  const evidence: Record<string, unknown> = { complete: false };
  try {
    await verifyServices(h, evidence);
    evidence.complete = true;
  } finally {
    // A failed run keeps the steps it finished, so the next failure shows how far it got.
    await writeFile(
      resolve(h.artifact, "services-evidence.json"),
      JSON.stringify(evidence, null, 2),
    );
  }
}
async function verifyServices(h: Harness, evidence: Record<string, unknown>) {
  const { cell, page, url, artifact } = h;
  await page.bringToFront();
  const network = parsed(
    await cell(
      `await tab.dev.network.start({maxRequests:20}); await tab.dev.trace.start({maxDurationMs:10000,maxBytes:4194304}); nodeRepl.write(JSON.stringify(await tab.dev.trace.status()));`,
    ),
  );
  assert.equal(network.state, "running");
  await page.reload();
  await page.evaluate(async () => {
    await Promise.all([
      fetch("/service-slow?secret=network-query-canary"),
      fetch("/service-fail"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const shifted = document.createElement("div");
    shifted.style.height = "120px";
    shifted.textContent = "Trace layout shift fixture";
    document.body.prepend(shifted);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const until = performance.now() + 150;
    while (performance.now() < until) {}
  });
  const trace = parsed(
    await cell(
      "var traceResult=await tab.dev.trace.stop(); nodeRepl.write(JSON.stringify(traceResult));",
    ),
  );
  assert(trace.path && trace.summaryPath);
  const traceBytes = await readFile(trace.path);
  assert(traceBytes.length > 0 && traceBytes.length <= 4194304);
  assert.equal(
    trace.sha256,
    createHash("sha256").update(traceBytes).digest("hex"),
  );
  assert.equal(trace.bytes, traceBytes.length);
  assert(trace.summary.longTasks.count >= 1, JSON.stringify(trace.summary));
  assert(
    trace.summary.navigations.some(
      (n: { fcpMs: number | null }) => n.fcpMs !== null && n.fcpMs >= 0,
    ),
    JSON.stringify(trace.summary),
  );
  assert(trace.summary.lcp?.ms >= 0, JSON.stringify(trace.summary));
  assert(trace.summary.cls?.value > 0, JSON.stringify(trace.summary));
  assert.doesNotMatch(JSON.stringify(trace.network), /network-query-canary/);
  assert(trace.network.requests >= 2);
  evidence.trace = { ...trace, path: trace.path };
  const summary = parsed(
    await cell(
      "nodeRepl.write(JSON.stringify(await tab.dev.network.stop({slowest:10,failed:10})));",
    ),
  );
  assert(summary.requests >= 2);
  assert(summary.failed.some((r: { status?: number }) => r.status === 503));
  assert.doesNotMatch(JSON.stringify(summary), /network-query-canary/);
  evidence.network = summary;
  await cell("await tab.dev.network.summary()", /network_not_running/);
  await cell(
    "await tab.dev.trace.start({maxDurationMs:1000,maxBytes:1048576});",
  );
  await new Promise((r) => setTimeout(r, 1400));
  const auto = parsed(
    await cell("nodeRepl.write(JSON.stringify(await tab.dev.trace.stop()));"),
  );
  assert.equal(auto.autoStopped, true);
  assert(auto.bytes <= 1048576);
  evidence.autoTrace = auto;
  const retainedHarness = {
    cell,
    page,
    url,
    registry: h.registry,
    artifact,
    artifactRoot: resolve(artifact, "private/artifacts"),
  };
  evidence.forcedTraceCap = await verifyTraceCaps(retainedHarness);
  await cell(
    "await tab.recording.start({fps:5,maxWidth:800,maxDurationMs:5000});",
  );
  await cell("await tab.recording.start()", /recording_already_running/);
  await cell(
    "await tab.playwright.getByRole('button',{name:'Increment',exact:true}).click();",
  );
  await new Promise((r) => setTimeout(r, 650));
  const recording = parsed(
    await cell(
      "nodeRepl.write(JSON.stringify(await tab.recording.stop({keepFrames:true})));",
    ),
  );
  const gif = await readFile(recording.path);
  assert.equal(gif.subarray(0, 6).toString(), "GIF89a");
  assert.equal(gif.at(-1), 0x3b);
  assert.equal(
    recording.sha256,
    createHash("sha256").update(gif).digest("hex"),
  );
  assert(recording.frames >= 2);
  assert(recording.actions.some((a: { kind: string }) => /click/.test(a.kind)));
  assert(recording.framePaths.length === recording.frames);
  const decoded = await page.evaluate(
    async (bytes) => {
      const decoder = new ImageDecoder({
        type: "image/gif",
        data: new Uint8Array(bytes),
      });
      await decoder.tracks.ready;
      const track = decoder.tracks.selectedTrack;
      if (!track) throw new Error("GIF track missing");
      let duration = 0;
      for (let i = 0; i < track.frameCount; i++) {
        const { image } = await decoder.decode({ frameIndex: i });
        duration += (image.duration ?? 0) / 1000;
        image.close();
      }
      decoder.close();
      return { frames: track.frameCount, duration };
    },
    [...gif],
  );
  assert.equal(decoded.frames, recording.frames);
  assert(
    Math.abs(decoded.duration - recording.gifDurationMs) <= 20,
    JSON.stringify({ decoded, recording }),
  );
  assert(
    Math.abs(
      decoded.duration + recording.firstFrameMs - recording.durationMs,
    ) <= 60,
  );
  evidence.recording = { ...recording, decoded };
  evidence.recordingClock = await verifyRecordingTimeline(
    retainedHarness,
    recording,
  );
  const privacy = await page.evaluate(
    async ({ bytes }) => {
      const decoder = new ImageDecoder({
        type: "image/gif",
        data: new Uint8Array(bytes),
      });
      const { image } = await decoder.decode({ frameIndex: 0 });
      const canvas = new OffscreenCanvas(
        image.displayWidth,
        image.displayHeight,
      );
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no canvas");
      ctx.drawImage(image, 0, 0);
      const box = document
        .querySelector("input[type=password]")
        ?.getBoundingClientRect();
      if (!box) throw new Error("password box missing");
      const scale = image.displayWidth / innerWidth;
      const pixel = ctx.getImageData(
        Math.round((box.x + 5) * scale),
        Math.round((box.y + 5) * scale),
        1,
        1,
      ).data;
      image.close();
      decoder.close();
      return [...pixel];
    },
    { bytes: [...gif] },
  );
  assert.deepEqual(
    privacy,
    [0, 0, 0, 255],
    "recording pixels preserve secure-field redaction",
  );
  const action = recording.actions.find(
    (a: { x?: number; y?: number }) =>
      Number.isFinite(a.x) && Number.isFinite(a.y),
  );
  assert(action, "recording retains actual action coordinates");
  const frameIndex = recording.frameTimes.findIndex(
    (f: { startMs: number }) =>
      f.startMs >= action.t && f.startMs < action.t + 1200,
  );
  assert(frameIndex >= 0, "action has a real or declared copied overlay frame");
  const overlay = await page.evaluate(
    async ({ bytes, index, x, y }) => {
      const decoder = new ImageDecoder({
        type: "image/gif",
        data: new Uint8Array(bytes),
      });
      const { image } = await decoder.decode({ frameIndex: index });
      const canvas = new OffscreenCanvas(
        image.displayWidth,
        image.displayHeight,
      );
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no canvas");
      ctx.drawImage(image, 0, 0);
      const scale = image.displayWidth / innerWidth;
      const read = (px: number, py: number) => [
        ...ctx.getImageData(px, py, 1, 1).data,
      ];
      const result = {
        ring: read(Math.round(x * scale) + 12, Math.round(y * scale)),
        label: read(11, 10),
        labelBackground: read(8, 8),
        progress: read(1, image.displayHeight - 2),
      };
      image.close();
      decoder.close();
      return result;
    },
    { bytes: [...gif], index: frameIndex, x: action.x, y: action.y },
  );
  assert(
    overlay.ring[0] > 200 && overlay.ring[1] < 100 && overlay.ring[2] > 80,
    JSON.stringify(overlay),
  );
  assert(overlay.label.slice(0, 3).every((c) => c > 240));
  assert(overlay.labelBackground.slice(0, 3).every((c) => c < 80));
  assert(overlay.progress[0] > 200 && overlay.progress[2] > 80);
  evidence.recordingOverlay = overlay;
  evidence.copiedRecording = await verifyCopiedRecording(retainedHarness);
  const clipboard = parsed(
    await cell(
      "await tab.clipboard.write([{entries:[{mimeType:'text/plain',text:'rich-browser-clipboard'},{mimeType:'text/html',text:'<b>rich-browser-clipboard</b>'}]}]); nodeRepl.write(JSON.stringify(await tab.clipboard.read()));",
    ),
  );
  assert(
    clipboard.some((item: { entries: { mimeType: string; text?: string }[] }) =>
      item.entries.some(
        (e) =>
          e.mimeType === "text/html" &&
          e.text?.includes("rich-browser-clipboard"),
      ),
    ),
  );
  const largeClipboard = parsed(
    await cell(
      "var clipboardLargeText='R'.repeat(1200000); await tab.clipboard.write([{entries:[{mimeType:'text/plain',text:clipboardLargeText},{mimeType:'text/html',text:'<p>large rich clipboard</p>'}]}]); var clipboardLargeItems=await tab.clipboard.read(); if(!clipboardLargeItems.some(item=>item.entries.some(entry=>entry.mimeType==='text/plain'&&entry.text===clipboardLargeText)))throw new Error('rich clipboard >1MiB changed'); nodeRepl.write(JSON.stringify({bytes:clipboardLargeText.length,formats:clipboardLargeItems.flatMap(item=>item.entries.map(entry=>entry.mimeType))}));",
    ),
  );
  await cell(
    "await tab.clipboard.writeText(clipboardLargeText); if(await tab.clipboard.readText()!==clipboardLargeText)throw new Error('text clipboard >1MiB changed');",
  );
  evidence.largeClipboard = largeClipboard;
  evidence.clipboard = {
    formats: clipboard.flatMap((item: { entries: { mimeType: string }[] }) =>
      item.entries.map((e) => e.mimeType),
    ),
  };
  const clipboardPng = await page.screenshot({
    clip: { x: 0, y: 0, width: 8, height: 8 },
  });
  const clipboardPng64 = clipboardPng.toString("base64");
  await cell(
    `await tab.clipboard.write([{entries:[{mimeType:'image/png',base64:${JSON.stringify(clipboardPng64)}}]}]); var pngClipboard=await tab.clipboard.read(); if(!pngClipboard.some(item=>item.entries.some(entry=>entry.mimeType==='image/png'&&entry.base64===${JSON.stringify(clipboardPng64)})))throw new Error('clipboard PNG bytes changed');`,
  );
  await writeFile(resolve(artifact, "clipboard-png.png"), clipboardPng);
  evidence.clipboardPng = {
    bytes: clipboardPng.length,
    sha256: createHash("sha256").update(clipboardPng).digest("hex"),
  };
  const media = parsed(
    await cell(
      "nodeRepl.write(JSON.stringify(await tab.playwright.locator('#service-media').downloadMedia()));",
    ),
  );
  assert.equal((await readFile(media.path)).subarray(1, 4).toString(), "PNG");
  assert.equal(
    media.sha256,
    createHash("sha256")
      .update(await readFile(media.path))
      .digest("hex"),
  );
  evidence.media = media;
  const awaitedDownload = parsed(
    await cell(
      `var nextDownload=tab.playwright.waitForEvent('download',{timeout:10000}); await tab.playwright.getByRole('link',{name:'Download fixture',exact:true}).click(); var completedDownload=await nextDownload; var copiedPath=${JSON.stringify(resolve(artifact, "download-copy.txt"))}; await completedDownload.saveAs(copiedPath); var downloadStream=await completedDownload.createReadStream(); var streamed=[]; for await(var part of downloadStream)streamed.push(...part); nodeRepl.write(JSON.stringify({path:await completedDownload.path(),filename:completedDownload.suggestedFilename(),url:completedDownload.url(),failure:await completedDownload.failure(),streamed,copiedPath}));`,
    ),
  );
  assert.equal(
    await readFile(awaitedDownload.path, "utf8"),
    "rust-download-once\n",
  );
  assert.equal(
    await readFile(awaitedDownload.copiedPath, "utf8"),
    "rust-download-once\n",
  );
  assert.equal(
    Buffer.from(awaitedDownload.streamed).toString(),
    "rust-download-once\n",
  );
  assert.equal(awaitedDownload.filename, "fixture.txt");
  assert.equal(awaitedDownload.failure, null);
  await cell("await completedDownload.delete();");
  assert(!existsSync(awaitedDownload.path));
  await cell("await completedDownload.path()", /download_deleted/);
  evidence.awaitedDownload = awaitedDownload;
  evidence.helperRestart = await verifyHelperRestart(retainedHarness);
  await h.context.addCookies([
    { name: "logged_in_canary", value: "user-profile-secret", url },
  ]);
  // The fixture root holds a password field, and page evaluation refuses such a document, so
  // this check needs its own page. It also shows what the server received over HTTP.
  const cookieUrl = new URL("/isolated-cookies", url).href;
  assert(
    (await h.context.cookies(cookieUrl)).some(
      (cookie) => cookie.name === "logged_in_canary",
    ),
    "the user's profile would send the canary, so an empty isolated result means something",
  );
  const isolated = parsed(
    await cell(
      `var privateBrowser=await cua.getBrowser({isolated:true}); var privateTab=await privateBrowser.tabs.new({url:${JSON.stringify(cookieUrl)}}); await privateTab.playwright.waitForLoadState('domcontentloaded'); nodeRepl.write(JSON.stringify({id:privateBrowser.id,cookies:await privateTab.playwright.evaluate(()=>document.cookie),requestCookies:await privateTab.playwright.locator('#cookies').textContent(),visible:(await cua.listBrowsers({emit:false})).map(b=>b.id)}));`,
    ),
  );
  assert.equal(isolated.cookies, "");
  assert.equal(isolated.requestCookies, "");
  assert(
    isolated.visible.includes(isolated.id),
    "the owner can inventory its isolated endpoint",
  );
  await cell(
    "var ownAgain=await cua.getBrowser({id:privateBrowser.id}); if(ownAgain.id!==privateBrowser.id)throw new Error('owned isolated exact-id lookup failed');",
  );
  const entries = await readdir(h.registry);
  let profile: string | undefined;
  for (const name of entries) {
    const value = JSON.parse(await readFile(resolve(h.registry, name), "utf8"));
    if (value.id === isolated.id) profile = value.isolated?.profile;
  }
  assert(profile);
  assert(profile.startsWith(h.isolatedRoot));
  const marker = JSON.parse(
    await readFile(
      resolve(profile, "macos-computer-use-isolated.json"),
      "utf8",
    ),
  );
  assert(marker.chrome > 0);
  evidence.isolated = { id: isolated.id, profile, owner: marker.owner };
  await h.client.callTool({ name: "js_reset", arguments: {} });
  await eventually(
    async () => !existsSync(profile),
    Boolean,
    "isolated profile removed on reset",
  );
  evidence.ownerCrash = await verifyBrowserOwnerCrash(
    h.root,
    h.serverEnv,
    h.registry,
    h.isolatedRoot,
    async (id) => {
      const listed = parsed(
        await cell(
          "nodeRepl.write(JSON.stringify(await cua.listBrowsers({emit:false})));",
        ),
      );
      assert(
        !listed.some((browser: { id: string }) => browser.id === id),
        "another JS session cannot inventory the isolated endpoint",
      );
      await cell(
        `await cua.getBrowser({id:${JSON.stringify(id)}})`,
        /browser_transport_unavailable|select one/,
      );
    },
  );
}
