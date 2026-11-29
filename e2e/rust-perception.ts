// VM-only public-product E2E: native AppKit pixels, Vision, marks, retained zoom and click
// authority through the shipped Rust MCP server. Never run fixtures/capture on the host.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { assertUserFocusKept, frontmostApp } from "./focus-guard.js";
import { validateImage } from "./image-validate.js";
import { passiveCaptureSnapshot } from "./perception-consent-snapshot.js";
import { buildCaptureFixture } from "./rust-capture-fixture.js";
import { nativeMaskPixels } from "./rust-capture-mask-oracle.js";
import { type CaptureFixture, eventually } from "./rust-capture-readiness.js";
import { documentLayoutEvidence } from "./rust-document-layout.js";
import { verifyPerceptionPrivacy } from "./rust-perception-privacy.js";
import { publicRecordingEvidence } from "./rust-recording-public.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run via vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-perception-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
const sessions: Client[] = [];
const fixtures: CaptureFixture[] = [];
const receipts: object[] = [];
const consentSnapshots: object[] = [];
const privateSocket = socketPath();
let stagedWorker: string | undefined;
const focus = frontmostApp();
let outcome = "failed";
let stderr = "";
type Box = { x: number; y: number; width: number; height: number };
type Line = {
  id: string;
  text: string;
  confidence: number;
  bounds: Box;
  words?: { id: string; text: string; bounds: Box }[];
};
type Metadata = {
  captureId: string;
  windowId: number;
  pixelWidth: number;
  pixelHeight: number;
  sourcePixelWidth: number;
  sourcePixelHeight: number;
  bounds: Box;
  sourceRegion: Box;
  actedSince: boolean;
  mimeType: string;
};
type Observation = {
  observationId: string;
  elements?: { role: string }[];
  windows: { windowId: number }[];
  ocr?: { lines: Line[]; structure?: { available: boolean }; level: string };
  marks?: {
    marks: { id: string; source: string; bounds: Box }[];
    annotated: boolean;
  };
  screenshot?: Metadata;
};
type FixtureState = {
  pid: number;
  window: Box;
  clicks: { target: string }[];
  items: { key: string; text: string; rect: Box }[];
  secureControls: Box[];
};
type ToolReply = Awaited<ReturnType<Client["callTool"]>>;
function data<T>(reply: ToolReply): T {
  if (reply.structuredContent)
    return (reply.structuredContent as { data: T }).data;
  for (const item of reply.content) {
    if (item.type !== "text") continue;
    try {
      const output = JSON.parse(item.text) as { ok?: boolean; data?: T };
      if (output.ok && output.data) return output.data;
    } catch {
      /* Compact AX text is followed by JSON extras. */
    }
  }
  throw new Error("Tool returned no readable structured metadata");
}
async function session() {
  assert.ok(stagedWorker, "The VM test worker was not staged");
  const client = new Client({ name: "rust-perception-e2e", version: "1" });
  const launch = productLaunch(root, "mcp", {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    MACOS_COMPUTER_USE_APP_PATH: stagedWorker,
    MACOS_COMPUTER_USE_SOCKET_PATH: privateSocket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_TRACE_FILE: resolve(privateDirectory, "trace.jsonl"),
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  });
  await writeFile(
    resolve(artifact, "runtime-identity.json"),
    JSON.stringify(
      { command: launch.command, worker: stagedWorker, socket: privateSocket },
      null,
      2,
    ),
  );
  const transport = new StdioClientTransport({
    ...launch,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  sessions.push(client);
  return client;
}
async function consentSnapshot(
  client: Client,
  operation: string,
  phase: "before" | "after",
) {
  const socket =
    process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET ?? `${privateSocket}.engine`;
  const status = await passiveCaptureSnapshot(socket);
  consentSnapshots.push({
    operation,
    phase,
    session: sessions.indexOf(client),
    status,
  });
  await writeFile(
    resolve(artifact, "consent-snapshots.json"),
    JSON.stringify(consentSnapshots, null, 2),
  );
}
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  expectedError?: string,
) {
  const captureRelated =
    [
      "macos_screenshot",
      "macos_zoom",
      "macos_read_text",
      "macos_drag",
      "macos_click",
      "macos_record",
    ].includes(name) ||
    (name === "macos_observe" &&
      (args.includeScreenshot === true || args.text === "ocr" || !!args.marks));
  if (captureRelated) await consentSnapshot(client, name, "before");
  let reply: ToolReply;
  try {
    reply = await client.callTool(
      { name, arguments: args },
      { timeout: 65_000 },
    );
  } finally {
    // A passive status read never replays a failed or uncertain capture or input.
    if (captureRelated)
      await consentSnapshot(client, name, "after").catch(() => {});
  }
  receipts.push({
    name,
    args,
    isError: reply.isError,
    structured: reply.structuredContent,
    text: reply.content.filter((item) => item.type === "text"),
    images: reply.content.filter((item) => item.type === "image").length,
  });
  await writeFile(
    resolve(artifact, "receipts.json"),
    JSON.stringify(receipts, null, 2),
  );
  if (expectedError) {
    assert.equal(reply.isError, true, JSON.stringify(reply));
    assert.match(JSON.stringify(reply), new RegExp(expectedError));
  } else assert.notEqual(reply.isError, true, JSON.stringify(reply));
  return reply;
}
async function image(reply: ToolReply, name: string) {
  const pixels = reply.content.find((item) => item.type === "image");
  assert.ok(pixels?.type === "image", "Expected real native image content");
  const bytes = Buffer.from(pixels.data, "base64");
  assert.ok(bytes.length > 100);
  await writeFile(resolve(artifact, name), bytes);
  return bytes;
}
function inside(inner: Box, outer: Box) {
  return (
    inner.x >= outer.x - 2 &&
    inner.y >= outer.y - 2 &&
    inner.x + inner.width <= outer.x + outer.width + 2 &&
    inner.y + inner.height <= outer.y + outer.height + 2
  );
}
try {
  stagedWorker = await stageTestWorker(root);
  const fixture = await buildCaptureFixture(
    root,
    privateDirectory,
    fixtures,
    "Native Perception Canvas",
    "dev.novnski.macos-computer-use.native-perception",
    "e2e/OcrFixture.swift",
  );
  const readState = async () =>
    JSON.parse(await readFile(fixture.state, "utf8")) as FixtureState;
  await eventually(
    async () => (await readState()).items?.length > 10,
    "Native canvas did not publish drawn-item geometry",
  );
  const initial = await readState();
  await writeFile(
    resolve(artifact, "native-fixture.json"),
    JSON.stringify(initial, null, 2),
  );
  const client = await session();
  const isolated = await session();
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of [
    "macos_observe",
    "macos_read_text",
    "macos_screenshot",
    "macos_zoom",
    "macos_click",
  ])
    assert.ok(tools.includes(name), `${name} absent from public catalog`);
  assert.ok(
    !tools.some((name) => name.startsWith("mcu_rust_")),
    "Public session unexpectedly exposes migration probes",
  );
  await call(
    client,
    "macos_zoom",
    { imageRegion: { x: 0, y: 0, width: 20, height: 20 } },
    "no_capture",
  );
  const ax = data<Observation>(
    await call(client, "macos_observe", {
      app: fixture.bundle,
      format: "json",
      limit: 500,
    }),
  );
  assert.ok(ax.windows.length > 0);
  const windowId = ax.windows[0]?.windowId;
  assert.ok(windowId);
  assert.ok(!ax.elements?.some((element) => element.role === "AXMenuBar"));
  const menuObservation = data<Observation>(
    await call(client, "macos_observe", {
      app: fixture.bundle,
      windowId,
      includeMenuBar: true,
      format: "json",
      limit: 500,
    }),
  );
  assert.ok(
    menuObservation.elements?.some((element) => element.role === "AXMenuBar"),
    "Explicitmenu-bar observation was dropped",
  );
  const smallReply = await call(client, "macos_screenshot", {
    app: fixture.bundle,
    windowId,
    maxLongEdge: 400,
    maxPixels: 120_000,
  });
  const small = data<Metadata>(smallReply);
  const smallBytes = await image(smallReply, "native-small.png");
  assert.ok(small.pixelWidth <= 400 && small.pixelHeight <= 400);
  assert.ok(small.pixelWidth * small.pixelHeight <= 120_000);
  assert.equal(smallBytes.readUInt32BE(16), small.pixelWidth);
  assert.equal(smallBytes.readUInt32BE(20), small.pixelHeight);
  await call(
    isolated,
    "macos_zoom",
    { imageRegion: { x: 0, y: 0, width: 20, height: 20 } },
    "no_capture",
  );
  await call(
    client,
    "macos_zoom",
    {
      windowId: windowId + 100_000,
      imageRegion: { x: 0, y: 0, width: 20, height: 20 },
    },
    "capture_mismatch",
  );
  await call(
    client,
    "macos_zoom",
    { imageRegion: { x: -100, y: -100, width: 10, height: 10 } },
    "invalid_region",
  );
  const item = initial.items.find((item) => item.key === "invoice");
  assert.ok(item);
  const invoiceRegion = {
    ...item.rect,
    x: item.rect.x - initial.window.x + small.bounds.x,
    y: item.rect.y - initial.window.y + small.bounds.y,
  };
  const zoomReply = await call(client, "macos_zoom", {
    region: invoiceRegion,
    maxLongEdge: 8192,
    maxPixels: 40_000_000,
  });
  const zoom = data<Metadata>(zoomReply);
  await image(zoomReply, "native-invoice-zoom.png");
  assert.equal(zoom.captureId, small.captureId);
  assert.ok(
    Math.abs(
      zoom.pixelWidth -
        (item.rect.width * small.sourcePixelWidth) / small.bounds.width,
    ) <= 3,
    "Full-density zoom did not preserve native pixels",
  );
  assert.equal(zoom.actedSince, false);
  const securePath = initial.secureControls[0];
  assert.ok(securePath);
  const toPixels = (x: number, y: number) => ({
    x: ((x - initial.window.x) * small.pixelWidth) / initial.window.width,
    y: ((y - initial.window.y) * small.pixelHeight) / initial.window.height,
  });
  const pathStart = toPixels(
    securePath.x + securePath.width / 2,
    securePath.y - 8,
  );
  const pathEnd = toPixels(
    securePath.x + securePath.width / 2,
    securePath.y + securePath.height + 8,
  );
  const clicksBeforePath = (await readState()).clicks.length;
  await call(
    client,
    "macos_drag",
    {
      app: fixture.bundle,
      observationId: small.captureId,
      x: pathStart.x,
      y: pathStart.y,
      to_x: pathEnd.x,
      to_y: pathEnd.y,
    },
    "secure_field",
  );
  await Bun.sleep(150);
  assert.equal(
    (await readState()).clicks.length,
    clicksBeforePath,
    "A path crossing the native masked field dispatched mouse input",
  );
  await verifyPerceptionPrivacy(
    client,
    artifact,
    privateDirectory,
    initial.secureControls[0],
    initial.window,
    small.bounds,
  );
  const ocrReply = await call(client, "macos_read_text", {
    app: fixture.bundle,
    windowId,
    level: "fast",
    includeWords: true,
    structure: true,
    maxLines: 300,
    timeoutMs: 45_000,
  });
  const ocr = data<Observation>(ocrReply);
  assert.ok(ocr.ocr?.lines.length);
  const texts = ocr.ocr.lines.map((line) => line.text).join("\n");
  assert.match(texts, /4471.?B/);
  assert.match(texts, /9081.*Lighthouse/i);
  assert.doesNotMatch(texts, /7731|Secret.*visible/i);
  assert.ok(ocr.ocr.lines.every((line) => inside(line.bounds, small.bounds)));
  assert.ok(ocr.ocr.lines.some((line) => (line.words?.length ?? 0) > 1));
  assert.equal(
    ocrReply.content.filter((item) => item.type === "image").length,
    0,
    "Text-only OCR returned pixels",
  );
  const afterText = data<Metadata>(
    await call(client, "macos_zoom", { region: invoiceRegion }),
  );
  assert.equal(
    afterText.captureId,
    small.captureId,
    "Text read replaced the session's retained screenshot",
  );
  const target = ocr.ocr.lines.find((line) => /Approve Order/i.test(line.text));
  assert.ok(target, "Native OCR did not find the drawn Approve Order target");
  await call(client, "macos_click", {
    app: fixture.bundle,
    observationId: ocr.observationId,
    textId: target.id,
  });
  await eventually(
    async () =>
      (await readState()).clicks.some((click) => click.target === "approve"),
    "OCR target click did not reach the native canvas",
  );
  await call(
    client,
    "macos_click",
    {
      app: fixture.bundle,
      observationId: ocr.observationId,
      textId: target.id,
    },
    "stale_observation",
  );
  const marksReply = await call(client, "macos_observe", {
    app: fixture.bundle,
    format: "json",
    marks: {
      level: "fast",
      sources: ["ax", "text", "shapes"],
      annotate: true,
      timeoutMs: 45_000,
    },
    includeScreenshot: true,
    image: { maxLongEdge: 1100, maxPixels: 1_150_000 },
  });
  const marked = data<Observation>(marksReply);
  await image(marksReply, "native-annotated-marks.png");
  assert.ok(marked.marks?.marks.length);
  assert.equal(marked.marks.annotated, true);
  assert.ok(marked.marks.marks.some((mark) => mark.source === "text"));
  assert.ok(
    marked.marks.marks.every((mark) => inside(mark.bounds, small.bounds)),
  );
  const jpegReply = await call(client, "macos_screenshot", {
    app: fixture.bundle,
    windowId,
    format: "jpeg",
    quality: 70,
    maxLongEdge: 500,
  });
  const jpeg = await image(jpegReply, "native-budgeted.jpeg");
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  const shot = data<Metadata>(jpegReply);
  const jpegContent = jpegReply.content.find((item) => item.type === "image");
  assert.ok(jpegContent?.type === "image");
  assert.equal(jpegContent.mimeType, "image/jpeg");
  assert.equal(shot.mimeType, "image/jpeg");
  const jpegInfo = validateImage(jpeg);
  assert.equal(jpegInfo.mimeType, "image/jpeg");
  assert.equal(jpegInfo.width, shot.pixelWidth);
  assert.equal(jpegInfo.height, shot.pixelHeight);
  assert.ok(Math.max(shot.pixelWidth, shot.pixelHeight) <= 500);
  assert.ok(shot.pixelWidth * shot.pixelHeight <= 1_150_000);
  const jpegQueries = resolve(privateDirectory, "jpeg-queries.json");
  await writeFile(jpegQueries, JSON.stringify({ classes: {}, regions: [] }));
  const jpegDecoded = JSON.parse(
    execFileSync(
      resolve(privateDirectory, "pixel-probe"),
      [resolve(artifact, "native-budgeted.jpeg"), jpegQueries],
      { cwd: root, encoding: "utf8" },
    ),
  ) as { width: number; height: number; whole: { pixels: number } };
  await writeFile(
    resolve(artifact, "native-budgeted-jpeg-pixels.json"),
    JSON.stringify(jpegDecoded, null, 2),
  );
  assert.equal(jpegDecoded.width, shot.pixelWidth);
  assert.equal(jpegDecoded.height, shot.pixelHeight);
  assert.equal(jpegDecoded.whole.pixels, shot.pixelWidth * shot.pixelHeight);
  const approve = initial.items.find((item) => item.key === "approve");
  assert.ok(approve);
  const x =
    ((approve.rect.x + approve.rect.width / 2 - initial.window.x) *
      shot.pixelWidth) /
    initial.window.width;
  const y =
    ((approve.rect.y + approve.rect.height / 2 - initial.window.y) *
      shot.pixelHeight) /
    initial.window.height;
  const beforeClicks = (await readState()).clicks.length;
  await call(client, "macos_click", {
    app: fixture.bundle,
    observationId: shot.captureId,
    x,
    y,
  });
  await eventually(
    async () => (await readState()).clicks.length > beforeClicks,
    "Screenshot-pixel authority did not reach native canvas",
  );
  assert.equal((await readState()).clicks.at(-1)?.target, "approve");
  const videoProbe = resolve(privateDirectory, "video-probe");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/RustRecordingProbe.swift",
      "-o",
      videoProbe,
    ],
    { cwd: root },
  );
  const nativeSecure = initial.secureControls[0];
  assert.ok(nativeSecure);
  const videoMask = nativeMaskPixels(
    {
      x: nativeSecure.x - 2,
      y: nativeSecure.y - 2,
      width: nativeSecure.width + 4,
      height: nativeSecure.height + 4,
    },
    initial.window,
    small.sourcePixelWidth,
    small.sourcePixelHeight,
  );
  const videoQuery = resolve(privateDirectory, "video-mask.json");
  await writeFile(videoQuery, JSON.stringify(videoMask));
  receipts.push({
    publicRecording: await publicRecordingEvidence(
      client,
      fixture.bundle,
      windowId,
      videoProbe,
      videoQuery,
      artifact,
    ),
  });
  receipts.push({
    documentLayout: await documentLayoutEvidence(
      client,
      root,
      privateDirectory,
      artifact,
      fixtures,
    ),
  });
  assertUserFocusKept(focus, "Rust native perception");
  outcome = "passed";
} finally {
  for (const client of sessions) await client.close().catch(() => {});
  for (const fixture of fixtures) fixture.process.kill();
  await Promise.all(fixtures.map((fixture) => fixture.process.exited));
  await writeFile(resolve(privateDirectory, "server.log"), stderr);
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        receipts: receipts.length,
        fixture: "AppKit drawn canvas; no AX text substitutes",
        hardwareAcceptance: false,
        repeat: "bun run vm run 27 rust-perception",
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify({ outcome, artifact }));
