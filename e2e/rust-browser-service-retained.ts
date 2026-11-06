// Retained production contracts against real Chrome, extension, Rust host and MCP. VM only.
// Fault inventory: cap exhaustion, missing/crowded captures, lost helper, partial publication,
// and old scoped handles accidentally dispatching after a reconnect. No actions are replayed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { Page } from "playwright-core";
import { eventually } from "./rust-action-settle-helpers";
import { cellJson } from "./rust-js-connection";

type Result = Awaited<ReturnType<Client["callTool"]>>;
export type ServiceHarness = {
  cell: (code: string, error?: RegExp) => Promise<Result>;
  page: Page;
  url: string;
  registry: string;
  artifact: string;
  artifactRoot: string;
};
const parse = cellJson;
export async function verifyTraceCaps(h: ServiceHarness) {
  await h.cell(
    "await tab.dev.trace.start({maxDurationMs:10000,maxBytes:1048576,categories:['blink.user_timing','devtools.timeline']});",
  );
  await h.page.evaluate(() => {
    const pad = "x".repeat(800);
    for (let i = 0; i < 20000; i++) performance.mark(`trace-cap-${i}-${pad}`);
  });
  await new Promise((resolve) => setTimeout(resolve, 750));
  const capped = parse(
    await h.cell("nodeRepl.write(JSON.stringify(await tab.dev.trace.stop()));"),
  );
  const bytes = await readFile(capped.path);
  assert(bytes.length > 0 && bytes.length <= 1048576);
  assert.equal(bytes.length, capped.bytes);
  assert.equal(capped.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert(
    capped.truncated || capped.bufferFull,
    `the deliberate trace flood reached a real cap: ${JSON.stringify(capped)}`,
  );
  if (capped.truncated)
    assert(capped.summaryIncomplete, "partial source is explicitly identified");
  await h.page.evaluate(() => performance.clearMarks());
  await writeFile(
    resolve(h.artifact, "forced-trace-cap.json"),
    JSON.stringify(capped, null, 2),
  );
  return capped;
}
type Timing = {
  capturedMs: number;
  startMs: number;
  copiedFromMs?: number;
  merged?: boolean;
};
export async function verifyRecordingTimeline(
  h: ServiceHarness,
  value: Record<string, unknown>,
  requireCopy = false,
) {
  const file = JSON.parse(
    await readFile(String(value.manifest ?? value.summaryPath), "utf8"),
  );
  const frames = file.frameTimes as Timing[];
  assert(frames.length > 0);
  const tick = (ms: number) => Math.round(ms / 10) * 10;
  let previous = Number.NEGATIVE_INFINITY;
  const firstCapture = frames.find(
    (frame) => frame.copiedFromMs === undefined,
  )?.capturedMs;
  for (const [index, frame] of frames.entries()) {
    assert.equal(
      frame.startMs,
      Math.max(tick(frame.capturedMs), previous + 20),
      `frame ${index} follows the centisecond/crowding clock`,
    );
    assert(
      frame.copiedFromMs === undefined ||
        frame.copiedFromMs <= frame.capturedMs ||
        frame.copiedFromMs === firstCapture,
      `frame ${index} declares a preceding or first capture`,
    );
    previous = frame.startMs;
  }
  if (requireCopy)
    assert(
      frames.some((frame) => frame.copiedFromMs !== undefined),
      "the real auto-stop fixture requires a declared repeated capture",
    );
  const bytes = await readFile(String(value.path));
  const decoded = await h.page.evaluate(
    async (data) => {
      const decoder = new ImageDecoder({
        type: "image/gif",
        data: new Uint8Array(data),
      });
      await decoder.tracks.ready;
      const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
      let elapsed = 0;
      const starts: number[] = [];
      for (let index = 0; index < count; index++) {
        const { image } = await decoder.decode({ frameIndex: index });
        starts.push(elapsed);
        elapsed += (image.duration ?? 0) / 1000;
        image.close();
      }
      decoder.close();
      return { starts, end: elapsed };
    },
    [...bytes],
  );
  const shown = frames.filter((frame) => !frame.merged);
  assert.equal(shown.length, decoded.starts.length);
  for (const [index, frame] of shown.entries())
    assert(
      Math.abs(
        decoded.starts[index] + Number(value.firstFrameMs) - frame.startMs,
      ) <= 1,
      `decoded frame ${index} plays at the declared start`,
    );
  assert(
    Math.abs(
      decoded.end +
        Number(value.firstFrameMs) -
        Math.max(tick(Number(value.durationMs)), previous + 20),
    ) <= 1,
    "decoded GIF ends at the real stop clock",
  );
  const report = {
    frames: frames.length,
    copied: frames.filter((f) => f.copiedFromMs !== undefined).length,
    crowded: frames.filter((f) => f.startMs > tick(f.capturedMs)).length,
    maxLateMs: Math.max(...frames.map((f) => f.startMs - tick(f.capturedMs))),
    decoded,
  };
  await writeFile(
    resolve(
      h.artifact,
      requireCopy ? "recording-copy-clock.json" : "recording-clock.json",
    ),
    JSON.stringify(report, null, 2),
  );
  return report;
}
export async function verifyCopiedRecording(h: ServiceHarness) {
  const worker = h.page
    .context()
    .serviceWorkers()
    .find((worker) => worker.url().startsWith("chrome-extension://"));
  assert(worker, "real extension worker is available");
  // Delay delivery of genuine Chrome screenshot replies. No picture, timestamp or input is fabricated.
  await worker.evaluate(() => {
    const scope = globalThis as typeof globalThis & {
      __mcuRetainedCaptureRestore?: () => void;
    };
    const original = chrome.debugger.sendCommand;
    let seen = 0;
    const delayed = async (...args: unknown[]) => {
      const reply = await Reflect.apply(original, chrome.debugger, args);
      if (args[1] === "Page.captureScreenshot" && ++seen > 1)
        await new Promise((resolve) => setTimeout(resolve, 1600));
      return reply;
    };
    chrome.debugger.sendCommand = delayed as typeof original;
    scope.__mcuRetainedCaptureRestore = () => {
      chrome.debugger.sendCommand = original;
      delete scope.__mcuRetainedCaptureRestore;
    };
  });
  try {
    await h.cell(
      "await tab.recording.start({maxDurationMs:1000,fps:10,maxWidth:320});",
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await h.cell(
      "for(var overlayIndex=0;overlayIndex<30;overlayIndex++)await tab.playwright.getByLabel('Name',{exact:true}).fill('Overlay '+overlayIndex);",
    );
    await new Promise((resolve) => setTimeout(resolve, 1700));
    const result = parse(
      await h.cell(
        "nodeRepl.write(JSON.stringify(await tab.recording.stop()));",
      ),
    );
    assert.equal(result.reason, "duration_limit");
    assert(result.actions.some((a: { kind: string }) => a.kind === "fill"));
    assert(
      result.durationMs <= 1010,
      "the reply delay cannot extend the requested capture duration",
    );
    await verifyRecordingTimeline(h, result, true);
    return result;
  } finally {
    await worker.evaluate(() => {
      (
        globalThis as typeof globalThis & {
          __mcuRetainedCaptureRestore?: () => void;
        }
      ).__mcuRetainedCaptureRestore?.();
    });
  }
}
async function published(root: string) {
  const result: string[] = [];
  for (const kind of ["traces", "recordings"]) {
    for (const name of await readdir(resolve(root, kind)).catch(
      () => [] as string[],
    )) {
      if (!name.startsWith(".")) result.push(`${kind}/${name}`);
    }
  }
  return result.sort();
}
export async function verifyHelperRestart(h: ServiceHarness) {
  const id = parse(
    await h.cell("nodeRepl.write(JSON.stringify({id:browser.id}));"),
  ).id;
  let nativePid: number | undefined;
  for (const name of await readdir(h.registry)) {
    const entry = JSON.parse(await readFile(resolve(h.registry, name), "utf8"));
    if (entry.id === id) {
      nativePid = entry.pid;
      break;
    }
  }
  assert(Number.isSafeInteger(nativePid) && Number(nativePid) > 0);
  const before = await published(h.artifactRoot);
  await h.cell(
    "await tab.dev.trace.start({maxDurationMs:10000,maxBytes:1048576}); await tab.recording.start({maxDurationMs:10000,fps:2,maxWidth:320});",
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.kill(Number(nativePid), "SIGKILL");
  await eventually(
    async () => {
      for (const name of await readdir(h.registry)) {
        const entry = JSON.parse(
          await readFile(resolve(h.registry, name), "utf8").catch(() => "{}"),
        );
        if (entry.id === id && entry.pid !== nativePid) return entry.pid;
      }
      return 0;
    },
    (pid) => pid > 0,
    "native helper reconnected",
  );
  await h.cell("await tab.dev.trace.stop()", /browser_|trace_interrupted/);
  await h.cell("await tab.recording.stop()", /browser_|recording_interrupted/);
  assert.deepEqual(
    await published(h.artifactRoot),
    before,
    "helper loss never publishes incomplete trace/GIF outputs",
  );
  await h.cell(
    `var browser=await cua.getBrowser({id:${JSON.stringify(id)}}); var tab=await browser.tabs.get((await browser.tabs.list()).find(t=>t.url===${JSON.stringify(h.url)}).id); await tab.dev.trace.start({maxDurationMs:2000,maxBytes:1048576});`,
  );
  const fresh = parse(
    await h.cell("nodeRepl.write(JSON.stringify(await tab.dev.trace.stop()));"),
  );
  assert(fresh.bytes > 0);
  assert.equal(
    fresh.sha256,
    createHash("sha256")
      .update(await readFile(fresh.path))
      .digest("hex"),
  );
  const report = {
    oldNativePid: nativePid,
    before,
    after: await published(h.artifactRoot),
    freshTrace: fresh,
  };
  await writeFile(
    resolve(h.artifact, "helper-restart.json"),
    JSON.stringify(report, null, 2),
  );
  return report;
}
