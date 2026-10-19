// Repeat: bun run build && bun run e2e:perception
// Before numbers from an older build: MACOS_COMPUTER_USE_BASELINE=<checkout containing dist/ and
// build/macOS Computer Use Worker.app> bun run e2e:perception
// Real MCP over stdio, the AppKit fixture, ScreenCaptureKit pixels, and Vision OCR of the images the
// server returned (docs/features/perception-budget.md). Records bytes, pixels, estimated tokens and
// wall time per call into artifacts/perception-<time>/.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { validateImage } from "../src/images.js";
import { queryWorker } from "../src/native.js";
import { isInteractive, toolProfiles } from "../src/perception.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { gatewayDir as gatewayDirectory, socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(
  root,
  `artifacts/perception-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
const testSocket = socketPath();
const app = "dev.novnski.macos-computer-use.fixture";
const fixtureApp = resolve(root, "build/macOS Computer Use Fixture.app");
await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
await writeFile(
  resolve(fixtureApp, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${app}</string><key>CFBundleName</key><string>macOS Computer Use Fixture</string><key>CFBundleExecutable</key><string>macos-computer-use-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
for (const [name, args] of [
  [
    "probe",
    ["clang", "-c", "e2e/AlertProbe.c", "-o", resolve(dir, "AlertProbe.o")],
  ],
  [
    "fixture",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/Fixture.swift",
      resolve(dir, "AlertProbe.o"),
      "-o",
      resolve(fixtureApp, "Contents/MacOS/macos-computer-use-fixture"),
    ],
  ],
  ["ocr", ["swiftc", "e2e/ImageText.swift", "-o", resolve(dir, "image-text")]],
] as const) {
  const result = spawnSync("xcrun", args, { cwd: root, encoding: "utf8" });
  await writeFile(
    resolve(dir, `compile-${name}.log`),
    result.stdout + result.stderr,
  );
  assert.equal(result.status, 0, `Compile ${name}; see ${dir}`);
}

type Box = { x: number; y: number; width: number; height: number };
type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  depth: number;
  secure?: boolean;
  parent?: string;
  bounds?: Box;
  enabled?: boolean;
  focused?: boolean;
};
type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
  truncated: boolean;
};
type ImageMeta = {
  mimeType: string;
  windowId: number;
  pixelWidth: number;
  pixelHeight: number;
  sourcePixelWidth: number;
  sourcePixelHeight: number;
  pixelsPerPoint: number;
  bounds: Box;
  capturedAt: string;
  captureId: string;
};
type ZoomMeta = {
  mimeType: string;
  windowId: number;
  captureId: string;
  pixelWidth: number;
  pixelHeight: number;
  pixelsPerPoint: number;
  region: Box;
  imageRegion: Box;
  sourceRegion: Box;
  capturedAt: string;
  ageMs: number;
  actedSince: boolean;
};
type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };
type Structured = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
type Reply = {
  content: Content[];
  structured?: Structured;
  isError: boolean;
  ms: number;
};
type Row = {
  build: "before" | "after" | "after-off" | "after-codex" | "after-gateway";
  step: string;
  tool: string;
  args: Record<string, unknown>;
  ms: number;
  runs: number[];
  contentTextBytes: number;
  structuredBytes: number;
  imageBytes: number;
  imageBase64Bytes: number;
  imageMime?: string;
  width?: number;
  height?: number;
  pixels: number;
  estimatedTokens: number;
  /** Estimated tokens each client hands its model (docs/features/perception-budget.md). */
  forwarded: { claudeCode: number; codex: number; wholeResult: number };
};

const rows: Row[] = [];
const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
const catalogs: Record<string, unknown>[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed)
    throw new Error(
      `${name}: ${JSON.stringify(detail ?? null).slice(0, 2000)}`,
    );
}
const statePath = resolve(dir, "fixture.json");
const fixtureState = async () =>
  JSON.parse(await readFile(statePath, "utf8")) as {
    pid: number;
    clicks: number;
  };
const command = (value: string) => writeFile(`${statePath}.cmd`, value);
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(40);
  }
}
function ocr(path: string): { text: string; box: Box }[] {
  const rows = JSON.parse(
    execFileSync(resolve(dir, "image-text"), [path, "--boxes"], {
      encoding: "utf8",
    }),
  ) as ({ text: string } & Box)[];
  return rows.map(({ text, ...box }) => ({ text, box }));
}
const centre = (box: Box) => [box.x + box.width / 2, box.y + box.height / 2];

/** Separate MCP sessions over stdio share the private production worker daemon. */
async function connect(
  serverPath: string,
  env: Record<string, string> = {},
  options: { name?: string; command?: string } = {},
) {
  const client = new Client({
    name: options.name ?? "perception-e2e",
    version: "1",
  });
  const transport = new StdioClientTransport({
    command: options.command ?? process.execPath,
    args: [serverPath],
    stderr: "pipe",
    env: {
      ...process.env,
      MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
      MACOS_COMPUTER_USE_SOCKET_PATH: testSocket,
      ...env,
    } as Record<string, string>,
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  await client.connect(transport);
  async function call(name: string, args: Record<string, unknown> = {}) {
    const started = performance.now();
    const result = await client.callTool({ name, arguments: args });
    return {
      content: result.content as Content[],
      structured: result.structuredContent as Structured | undefined,
      isError: result.isError === true,
      ms: performance.now() - started,
    } satisfies Reply;
  }
  return { client, call, stderr: () => stderr };
}
type Session = Awaited<ReturnType<typeof connect>>;
async function ok(session: Session, name: string, args = {}) {
  const reply = await session.call(name, args);
  assert.equal(
    reply.isError,
    false,
    `${name} ${JSON.stringify(args)}: ${JSON.stringify(reply.structured ?? reply.content).slice(0, 2000)}`,
  );
  return reply;
}
/** A refused call: a tool error with its code, or an MCP argument-validation error (no code). */
async function fails(session: Session, name: string, args: object) {
  let reply: Reply;
  try {
    reply = await session.call(name, args as Record<string, unknown>);
  } catch (error) {
    return { code: undefined, text: String(error) };
  }
  assert.equal(reply.isError, true, `${name} should fail`);
  return {
    code: reply.structured?.error?.code,
    text: reply.content
      .map((item) => (item.type === "text" ? item.text : ""))
      .join(""),
  };
}
const textOf = (reply: Reply) =>
  reply.content.find((item) => item.type === "text")?.text ?? "";
/** A js call's own output: the last text it wrote (documentation and state may come first). */
const jsOutput = (reply: Reply) =>
  reply.content.filter((item) => item.type === "text").at(-1)?.text ?? "";
function imageOf(reply: Reply) {
  const image = reply.content.find((item) => item.type === "image");
  assert.ok(image?.type === "image", "reply has an image");
  return { bytes: Buffer.from(image.data, "base64"), image };
}
function metaOf<T>(reply: Reply): T {
  return JSON.parse(textOf(reply)) as T;
}

/** Runs one call `runs` times and records the median wall time and the last reply's sizes. */
async function measure(
  session: Session,
  build: Row["build"],
  step: string,
  tool: string,
  args: Record<string, unknown>,
  runs = 3,
) {
  const times: number[] = [];
  let reply: Reply | undefined;
  for (let run = 0; run < runs; run++) {
    reply = await ok(session, tool, args);
    times.push(Math.round(reply.ms * 10) / 10);
  }
  assert.ok(reply);
  const text = reply.content
    .filter((item) => item.type === "text")
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("");
  const image = reply.content.find((item) => item.type === "image");
  let info: { width: number; height: number; mimeType: string } | undefined;
  let imageBytes = 0;
  if (image?.type === "image") {
    const bytes = Buffer.from(image.data, "base64");
    imageBytes = bytes.length;
    info = validateImage(bytes);
  }
  const pixels = info ? info.width * info.height : 0;
  const contentTextBytes = Buffer.byteLength(text);
  const row: Row = {
    build,
    step,
    tool,
    args,
    ms: [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)],
    runs: times,
    contentTextBytes,
    structuredBytes: reply.structured
      ? Buffer.byteLength(JSON.stringify(reply.structured))
      : 0,
    imageBytes,
    imageBase64Bytes: image?.type === "image" ? image.data.length : 0,
    ...(info
      ? { imageMime: info.mimeType, width: info.width, height: info.height }
      : {}),
    pixels,
    // Text at ~4 characters per token; images at width × height / 750 (Anthropic's estimate).
    estimatedTokens: Math.ceil(contentTextBytes / 4) + Math.ceil(pixels / 750),
    forwarded: forwarded(
      reply,
      contentTextBytes,
      pixels,
      image?.type === "image" ? image.data.length : 0,
    ),
  };
  rows.push(row);
  return { reply, row };
}

/**
 * Claude Code builds the model input from `content`; Codex sends only the serialized
 * structuredContent when present (dropping text and images); an Executor script that returns
 * the whole result shows both, with any inline image as base64 text.
 */
function forwarded(
  reply: Reply,
  textBytes: number,
  pixels: number,
  base64Bytes: number,
) {
  const image = Math.ceil(pixels / 750);
  const structured = reply.structured
    ? Buffer.byteLength(JSON.stringify(reply.structured))
    : 0;
  const claudeCode = Math.ceil(textBytes / 4) + image;
  return {
    claudeCode,
    codex: reply.structured ? Math.ceil(structured / 4) : claudeCode,
    wholeResult: Math.ceil((textBytes + structured + base64Bytes) / 4),
  };
}

/** A server started with `env` must exit before serving, naming the variable. */
async function refusesToStart(env: Record<string, string>, expected: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env: { ...process.env, ...env } as Record<string, string>,
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const refused = await new Client({ name: "refused", version: "1" })
    .connect(transport)
    .then(
      () => false,
      () => true,
    );
  await Bun.sleep(200);
  return {
    refused: refused && stderr.includes(expected),
    stderr: stderr.slice(0, 400),
  };
}

async function catalog(session: Session, label: string) {
  const started = performance.now();
  const { tools } = await session.client.listTools();
  const ms = performance.now() - started;
  const modelFacing = tools.map((tool) =>
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }),
  );
  const entry = {
    label,
    count: tools.length,
    names: tools.map((tool) => tool.name).sort(),
    wireBytes: Buffer.byteLength(JSON.stringify(tools)),
    modelFacingBytes: modelFacing.reduce(
      (sum, text) => sum + Buffer.byteLength(text),
      0,
    ),
    estimatedTokens: Math.ceil(
      modelFacing.reduce((sum, text) => sum + text.length, 0) / 4,
    ),
    ms: Math.round(ms * 10) / 10,
    largest: tools
      .map((tool) => ({
        name: tool.name,
        bytes: Buffer.byteLength(JSON.stringify(tool)),
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 6),
  };
  catalogs.push(entry);
  return { tools, entry };
}

async function observe(session: Session, args: Record<string, unknown> = {}) {
  const reply = await ok(session, "macos_observe", { app, ...args });
  return {
    reply,
    state: reply.structured?.data as unknown as Observation,
  };
}

/** The steps both builds support, with the arguments the baseline accepts. */
async function common(session: Session, build: Row["build"], size: string) {
  if (size === "default") {
    await measure(session, build, "permissions", "macos_permissions", {});
    await measure(session, build, "wait with observation", "macos_wait", {
      app,
      conditions: [
        {
          kind: "element",
          state: "appears",
          match: { role: "AXButton", title: "Increment" },
        },
      ],
      timeoutMs: 3000,
    });
  }
  const { state } = await observe(session);
  const windowId = state.windows[0].windowId;
  await measure(session, build, `observe ${size}`, "macos_observe", { app });
  const shot = await measure(
    session,
    build,
    `screenshot ${size}`,
    "macos_screenshot",
    { app, windowId },
  );
  await writeFile(
    resolve(dir, `${build}-screenshot-${size}.png`),
    imageOf(shot.reply).bytes,
  );
  await measure(session, build, `observe+screenshot ${size}`, "macos_observe", {
    app,
    includeScreenshot: true,
  });
  return windowId;
}

const focusAtStart = frontmostApp();
let fixture: BackgroundApp | undefined;
let status: "passed" | "failed" | "blocked" = "failed";
let blockedReason: string | undefined;
let failure: string | undefined;
const sessions: Session[] = [];
try {
  fixture = await launchInBackground(
    fixtureApp,
    [statePath],
    async () => (await fixtureState()).pid,
  );
  const baseline = process.env.MACOS_COMPUTER_USE_BASELINE;
  if (baseline) {
    const baselineRoot = resolve(root, baseline);
    assert.ok(
      existsSync(resolve(baselineRoot, "dist/server.js")),
      `${baselineRoot} has no dist/server.js`,
    );
    delete process.env.MACOS_COMPUTER_USE_APP_PATH;
    await stageTestWorker(baselineRoot);
    const before = await connect(resolve(baselineRoot, "dist/server.js"));
    sessions.push(before);
    await catalog(before, "before");
    await common(before, "before", "default");
    await command("resize 1280 800");
    await Bun.sleep(800);
    await common(before, "before", "large");
    await command("resize 680 640");
    await Bun.sleep(800);
    await before.client.close();
    sessions.pop();
    // A worker keeps the code it started with; let it exit before the next build is staged.
    await Bun.sleep(1000);
  }
  delete process.env.MACOS_COMPUTER_USE_APP_PATH;
  await stageTestWorker(root);
  const server = resolve(root, "dist/server.js");
  const after = await connect(server);
  sessions.push(after);
  const permissions = (await ok(after, "macos_permissions")).structured
    ?.data as Record<string, unknown>;
  if (permissions.screenRecording !== true) {
    status = "blocked";
    blockedReason =
      "Screen Recording is not granted to the staged worker; captures cannot be verified.";
    throw new Error(blockedReason);
  }

  // Profiles and schema size.
  const full = await catalog(after, "after full");
  check(
    "full profile publishes macos_find and macos_zoom",
    full.entry.names.includes("macos_find") &&
      full.entry.names.includes("macos_zoom"),
    full.entry.names,
  );
  const click = full.tools.find((tool) => tool.name === "macos_click");
  check(
    "shortened action descriptions keep the safety contract",
    /not verified/.test(click?.description ?? "") &&
      /never replay/.test(click?.description ?? "") &&
      JSON.stringify(click?.inputSchema).includes(
        "foreground_blocked_by_policy",
      ),
    click?.description,
  );
  // "" is an unset profile: the default must be core.
  for (const profile of ["core", "js-only", ""] as const) {
    const session = await connect(server, {
      MACOS_COMPUTER_USE_TOOL_PROFILE: profile,
    });
    sessions.push(session);
    const label = profile || "default";
    const { entry } = await catalog(session, `after ${label}`);
    check(
      `${label} profile publishes exactly its tools`,
      JSON.stringify(entry.names) ===
        JSON.stringify([...toolProfiles[profile || "core"]].sort()),
      entry.names,
    );
    if (profile === "core") {
      const none = await fails(session, "macos_zoom", {
        imageRegion: { x: 0, y: 0, width: 10, height: 10 },
      });
      check(
        "zoom in a session without a screenshot is no_capture",
        none.code === "no_capture",
        none,
      );
    }
    await session.client.close();
    sessions.pop();
  }
  const bogus = await refusesToStart(
    { MACOS_COMPUTER_USE_TOOL_PROFILE: "everything" },
    "MACOS_COMPUTER_USE_TOOL_PROFILE must be one of",
  );
  check(
    "an unknown profile stops the server with the valid values",
    bogus.refused,
    bogus.stderr,
  );

  // One result form per call (MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off), for clients that forward
  // only structuredContent (Codex) or the whole result (an Executor script).
  const single = await connect(server, {
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "off",
  });
  sessions.push(single);
  const offCatalog = await catalog(single, "after full, structuredContent off");
  const offPermissions = await measure(
    single,
    "after-off",
    "permissions",
    "macos_permissions",
    {},
  );
  const offObserve = await measure(
    single,
    "after-off",
    "observe default",
    "macos_observe",
    { app },
  );
  const offPaired = await measure(
    single,
    "after-off",
    "observe+screenshot default",
    "macos_observe",
    { app, includeScreenshot: true },
  );
  const offFind = await measure(
    single,
    "after-off",
    "find Increment",
    "macos_find",
    { app, role: "button", title: "Increment" },
  );
  const offError = await single.call("macos_click", {
    observationId: "00000000-0000-0000-0000-000000000000",
    elementId: "1",
  });
  check(
    "structuredContent off publishes no output schemas and returns one form",
    offCatalog.tools.every((tool) => tool.outputSchema === undefined) &&
      [offPermissions, offObserve, offPaired, offFind].every(
        (entry) => entry.reply.structured === undefined,
      ) &&
      (JSON.parse(textOf(offPermissions.reply)) as { ok: boolean }).ok ===
        true &&
      textOf(offObserve.reply).includes('AXButton "Increment"') &&
      offPaired.reply.content.some((item) => item.type === "image") &&
      textOf(offFind.reply).includes("1 of 1 matches"),
    {
      schemas: offCatalog.tools.filter((tool) => tool.outputSchema).length,
      observe: textOf(offObserve.reply).slice(0, 200),
    },
  );
  check(
    "structuredContent off keeps the JSON error with its code in the text",
    offError.isError &&
      offError.structured === undefined &&
      textOf(offError).includes('"code":"stale_observation"'),
    offError.content,
  );
  await single.call("turn_ended", {});
  await single.client.close();
  sessions.pop();
  for (const [name, value] of [
    ["MACOS_COMPUTER_USE_STRUCTURED_CONTENT", "sometimes"],
    ["MACOS_COMPUTER_USE_IMAGE_OUTPUT", "carrier-pigeon"],
  ]) {
    const bad = await refusesToStart(
      { [name]: value },
      `${name} must be one of`,
    );
    check(`an unknown ${name} value stops the server`, bad.refused, bad.stderr);
  }

  // Shape by client (auto): Codex is served one form with its images; Claude Code keeps both.
  const shapeWindow = (await observe(after)).state.windows[0].windowId;
  const codex = await connect(server, {}, { name: "codex-mcp-client" });
  sessions.push(codex);
  const codexCatalog = await catalog(codex, "after full, as Codex (auto)");
  const codexPermissions = await measure(
    codex,
    "after-codex",
    "permissions",
    "macos_permissions",
    {},
  );
  const codexObserve = await measure(
    codex,
    "after-codex",
    "observe default",
    "macos_observe",
    { app },
  );
  const codexPaired = await measure(
    codex,
    "after-codex",
    "observe+screenshot default",
    "macos_observe",
    { app, includeScreenshot: true },
  );
  await measure(
    codex,
    "after-codex",
    "screenshot default",
    "macos_screenshot",
    {
      app,
      windowId: shapeWindow,
    },
  );
  await measure(codex, "after-codex", "find Increment", "macos_find", {
    app,
    role: "button",
    title: "Increment",
  });
  check(
    "Codex (auto) gets no output schemas and one form per result, images included",
    codexCatalog.tools.every((tool) => tool.outputSchema === undefined) &&
      [codexPermissions, codexObserve, codexPaired].every(
        (entry) => entry.reply.structured === undefined,
      ) &&
      codexPaired.reply.content.some((item) => item.type === "image") &&
      (JSON.parse(textOf(codexPermissions.reply)) as { ok: boolean }).ok,
    { schemas: codexCatalog.tools.filter((tool) => tool.outputSchema).length },
  );
  await codex.client.close();
  sessions.pop();
  const claude = await connect(server, {}, { name: "claude-code" });
  sessions.push(claude);
  const claudeCatalog = await catalog(
    claude,
    "after full, as Claude Code (auto)",
  );
  const claudeObserve = await ok(claude, "macos_observe", { app });
  check(
    "Claude Code (auto) keeps output schemas and structuredContent",
    claudeCatalog.tools.some((tool) => tool.outputSchema !== undefined) &&
      claudeObserve.structured?.ok === true,
  );
  await claude.client.close();
  sessions.pop();
  const codexOn = await connect(
    server,
    { MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on" },
    { name: "codex-mcp-client" },
  );
  sessions.push(codexOn);
  const forcedOn = await ok(codexOn, "macos_observe", { app });
  await codexOn.client.close();
  sessions.pop();
  const inlineGateway = await connect(
    server,
    { MACOS_COMPUTER_USE_IMAGE_OUTPUT: "inline" },
    { name: "macos-computer-use-gateway" },
  );
  sessions.push(inlineGateway);
  const forcedInline = await ok(inlineGateway, "macos_screenshot", {
    app,
    windowId: shapeWindow,
  });
  await inlineGateway.client.close();
  sessions.pop();
  check(
    "the variables override auto for Codex and the gateway",
    forcedOn.structured?.ok === true &&
      forcedInline.content.some((item) => item.type === "image"),
  );

  // Through the real gateway (Executor's route): images become private files with a path.
  const gatewayDir = gatewayDirectory();
  const gatewaySocket = socketPath();
  // Exercise the gateway's production worker transport. connect() otherwise forces the
  // development-only stdio worker into the detached gateway process (capture times out on 14).
  const gatewayEnv = {
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_SOCKET_PATH: gatewaySocket,
  };
  const gatewayScript = resolve(root, "dist/gateway.js");
  const gateway = await connect(gatewayScript, gatewayEnv, {
    name: "executor",
    command: "node",
  });
  try {
    const opened = JSON.parse(
      textOf(await ok(gateway, "session_open", {})),
    ) as { session_id: string; serverPid: number };
    const session_id = opened.session_id;
    await Bun.write(
      resolve(dir, "gateway-permissions.json"),
      JSON.stringify(
        await ok(gateway, "macos_permissions", { session_id }),
        null,
        2,
      ),
    );
    const gatewayShot = await measure(
      gateway,
      "after-gateway",
      "screenshot default",
      "macos_screenshot",
      { session_id, app, windowId: shapeWindow },
    );
    await measure(
      gateway,
      "after-gateway",
      "observe+screenshot default",
      "macos_observe",
      { session_id, app, includeScreenshot: true },
    );
    await measure(
      gateway,
      "after-gateway",
      "observe default",
      "macos_observe",
      {
        session_id,
        app,
      },
    );
    await measure(
      gateway,
      "after-gateway",
      "permissions",
      "macos_permissions",
      {
        session_id,
      },
    );
    const fileText = gatewayShot.reply.content.find(
      (item) => item.type === "text" && item.text.includes('"imageFile"'),
    );
    const file = (
      JSON.parse(fileText?.type === "text" ? fileText.text : "{}") as {
        imageFile?: {
          path: string;
          width: number;
          height: number;
          bytes: number;
        };
      }
    ).imageFile;
    assert.ok(file, "gateway screenshot names an image file");
    const fileStat = await stat(file.path);
    const dirStat = await stat(dirname(file.path));
    const saved = validateImage(await readFile(file.path));
    check(
      "through the gateway the image is a private file, not inline base64",
      !gatewayShot.reply.content.some((item) => item.type === "image") &&
        file.path.startsWith(resolve(gatewayDir, "images")) &&
        (fileStat.mode & 0o777) === 0o600 &&
        (dirStat.mode & 0o777) === 0o700 &&
        saved.width === file.width &&
        saved.height === file.height &&
        fileStat.size === file.bytes,
      { file, mode: (fileStat.mode & 0o777).toString(8) },
    );
    await ok(gateway, "session_close", { session_id });
    let removed = false;
    for (let attempt = 0; attempt < 40 && !removed; attempt++) {
      removed = !existsSync(dirname(file.path));
      if (!removed) await Bun.sleep(100);
    }
    check("closing the gateway session removes its image files", removed, {
      directory: dirname(file.path),
    });
  } finally {
    await gateway.client.close().catch(() => {});
    try {
      execFileSync("node", [gatewayScript, "--stop"], {
        env: { ...process.env, ...gatewayEnv },
      });
    } catch {}
    await rm(gatewayDir, { recursive: true, force: true });
    await queryWorker("shutdown_if_idle", gatewaySocket).catch(() => {});
    await removeStoppedSocket(
      gatewaySocket,
      () => queryWorker("permissions", gatewaySocket),
      5000,
    ).catch(() => false);
  }

  // Before-equivalent and new requests at the fixture's default size.
  const windowId = await common(after, "after", "default");
  const legacy = { maxLongEdge: 8192, maxPixels: 40000000 };
  const fullShot = await measure(
    after,
    "after",
    "screenshot default, full density",
    "macos_screenshot",
    { app, windowId, ...legacy },
  );
  const fullMeta = metaOf<ImageMeta>(fullShot.reply);
  check(
    "full-density option returns the capture unscaled",
    fullMeta.pixelWidth === fullMeta.sourcePixelWidth &&
      fullMeta.pixelHeight === fullMeta.sourcePixelHeight,
    fullMeta,
  );
  const jpeg = await measure(
    after,
    "after",
    "screenshot default, jpeg 80",
    "macos_screenshot",
    { app, windowId, format: "jpeg" },
  );
  await writeFile(resolve(dir, "after-jpeg.jpg"), imageOf(jpeg.reply).bytes);
  const json = await measure(
    after,
    "after",
    "observe default, json",
    "macos_observe",
    { app, format: "json" },
  );
  const interactive = await measure(
    after,
    "after",
    "observe default, interactive",
    "macos_observe",
    { app, filter: "interactive" },
  );
  await measure(after, "after", "find Increment", "macos_find", {
    app,
    role: "button",
    title: "Increment",
  });

  // JPEG and invalid options first: the zoom checks below use the next PNG capture.
  const jpegReply = await ok(after, "macos_screenshot", {
    app,
    windowId,
    format: "jpeg",
    quality: 70,
  });
  const jpegInfo = validateImage(imageOf(jpegReply).bytes);
  check(
    "jpeg is a valid JPEG within the limits and smaller than the full-density PNG",
    jpegInfo.mimeType === "image/jpeg" &&
      Math.max(jpegInfo.width, jpegInfo.height) <= 1568 &&
      imageOf(jpegReply).bytes.length < imageOf(fullShot.reply).bytes.length,
    { jpegInfo, jpegBytes: imageOf(jpegReply).bytes.length },
  );
  for (const bad of [{ scale: 0 }, { maxLongEdge: 10 }, { quality: 101 }]) {
    const refused = await fails(after, "macos_screenshot", {
      app,
      windowId,
      ...bad,
    });
    check(
      `invalid image option ${JSON.stringify(bad)} is refused before capture`,
      refused.code === undefined || refused.code === "invalid_input",
      refused,
    );
  }

  // Screenshot: default size limits, metadata and real pixels.
  const shotReply = await ok(after, "macos_screenshot", { app, windowId });
  const shot = imageOf(shotReply);
  const meta = metaOf<ImageMeta>(shotReply);
  const shotInfo = validateImage(shot.bytes);
  const pngPath = resolve(dir, "after-default.png");
  await writeFile(pngPath, shot.bytes);
  check(
    "default screenshot fits 1568 px and 1.15 MP and matches its metadata",
    shotInfo.mimeType === "image/png" &&
      shotInfo.width === meta.pixelWidth &&
      shotInfo.height === meta.pixelHeight &&
      Math.max(meta.pixelWidth, meta.pixelHeight) <= 1568 &&
      meta.pixelWidth * meta.pixelHeight <= 1150000 &&
      meta.pixelWidth <= meta.sourcePixelWidth &&
      Math.abs(meta.pixelsPerPoint - meta.pixelWidth / meta.bounds.width) <
        0.001,
    { shotInfo, meta },
  );
  // Pixel mapping: OCR the returned image, compare with AX bounds, click the OCR'd pixel.
  const found = await ok(after, "macos_find", {
    app,
    role: "button",
    title: "Increment",
  });
  const foundData = found.structured?.data as {
    observationId: string;
    total: number;
    matches: Element[];
  };
  check(
    "macos_find returns the Increment button",
    foundData.total === 1 && foundData.matches[0]?.title === "Increment",
    foundData,
  );
  const button = foundData.matches[0];
  assert.ok(button.bounds);
  const lines = ocr(pngPath);
  const label = lines.find((line) => line.text.trim() === "Increment");
  check("OCR reads Increment in the default screenshot", !!label, lines);
  assert.ok(label);
  const [ocrX, ocrY] = centre(label.box);
  const expectedX =
    (button.bounds.x + button.bounds.width / 2 - meta.bounds.x) *
    meta.pixelsPerPoint;
  const expectedY =
    (button.bounds.y + button.bounds.height / 2 - meta.bounds.y) *
    meta.pixelsPerPoint;
  check(
    "the button's text sits where its AX bounds map in the scaled image",
    Math.abs(ocrX - expectedX) < 10 && Math.abs(ocrY - expectedY) < 10,
    { ocr: [ocrX, ocrY], expected: [expectedX, expectedY] },
  );

  // Zoom before any action: full density, same capture, readable.
  const margin = 12;
  const zoomRegion = {
    x: label.box.x - margin,
    y: label.box.y - margin,
    width: label.box.width + 2 * margin,
    height: label.box.height + 2 * margin,
  };
  const zoomReply = await measure(
    after,
    "after",
    "zoom Increment label",
    "macos_zoom",
    { imageRegion: zoomRegion },
  );
  const zoomMeta = metaOf<ZoomMeta>(zoomReply.reply);
  const zoomPath = resolve(dir, "after-zoom.png");
  await writeFile(zoomPath, imageOf(zoomReply.reply).bytes);
  const sourcePerPoint = meta.sourcePixelWidth / meta.bounds.width;
  check(
    "zoom returns the region at full density from the same capture",
    zoomMeta.captureId === meta.captureId &&
      zoomMeta.pixelWidth === zoomMeta.sourceRegion.width &&
      Math.abs(zoomMeta.pixelsPerPoint - sourcePerPoint) < 0.05 &&
      zoomMeta.pixelWidth > zoomRegion.width &&
      zoomMeta.actedSince === false,
    { zoomMeta, sourcePerPoint },
  );
  check(
    "OCR reads Increment in the zoom",
    ocr(zoomPath).some((line) => line.text.includes("Increment")),
    ocr(zoomPath),
  );
  const pointZoom = await ok(after, "macos_zoom", {
    region: button.bounds,
    windowId,
  });
  const pointMeta = metaOf<ZoomMeta>(pointZoom);
  check(
    "a screen-point region maps to the same window rectangle",
    Math.abs(pointMeta.region.x - button.bounds.x) <= 1 &&
      Math.abs(pointMeta.region.width - button.bounds.width) <= 1,
    { pointMeta, bounds: button.bounds },
  );
  const both = await fails(after, "macos_zoom", {
    region: button.bounds,
    imageRegion: zoomRegion,
  });
  const outside = await fails(after, "macos_zoom", {
    imageRegion: { x: 50000, y: 50000, width: 10, height: 10 },
  });
  const otherWindow = await fails(after, "macos_zoom", {
    imageRegion: zoomRegion,
    windowId: 2147483647,
  });
  check(
    "zoom refuses ambiguous, outside and other-window requests",
    both.code === "invalid_input" &&
      outside.code === "invalid_region" &&
      otherWindow.code === "capture_mismatch",
    { both, outside, otherWindow },
  );

  // Clicking a pixel read off the scaled image goes through the native coordinate path.
  const statusLabel = lines.find((line) => line.text.startsWith("Clicks"));
  assert.ok(statusLabel, "the captured Clicks label was located");
  const statusRegion = {
    x: statusLabel.box.x - margin,
    y: statusLabel.box.y - margin,
    width: statusLabel.box.width + 6 * margin,
    height: statusLabel.box.height + 2 * margin,
  };
  const beforeActionZoom = imageOf(
    await ok(after, "macos_zoom", { imageRegion: statusRegion }),
  ).bytes;
  await writeFile(
    resolve(dir, "after-zoom-before-action.png"),
    beforeActionZoom,
  );
  const clicksBefore = (await fixtureState()).clicks;
  await ok(after, "macos_click", {
    observationId: foundData.observationId,
    x: meta.bounds.x + ocrX / meta.pixelsPerPoint,
    y: meta.bounds.y + ocrY / meta.pixelsPerPoint,
  });
  await until(
    fixtureState,
    (value) => value.clicks === clicksBefore + 1,
    "click at an OCR pixel of the scaled screenshot",
  );
  check("a click at a scaled-screenshot pixel presses that button", true);

  // The zoom still shows the stored capture after the action, and says so.
  if (statusLabel) {
    const stale = await ok(after, "macos_zoom", { imageRegion: statusRegion });
    const staleMeta = metaOf<ZoomMeta>(stale);
    const stalePath = resolve(dir, "after-zoom-stale.png");
    await writeFile(stalePath, imageOf(stale).bytes);
    const staleText = ocr(stalePath)
      .map((line) => line.text)
      .join(" ");
    // Exact retained pixels are the contract. Vision can read "0" as "O" even at full density;
    // keep OCR as diagnostic evidence, and require byte-identical PNGs before/after the click.
    check(
      "zoom after an action shows the old pixels and reports actedSince",
      staleMeta.actedSince === true &&
        staleMeta.captureId === meta.captureId &&
        imageOf(stale).bytes.equals(beforeActionZoom),
      { staleMeta, staleText, scaledOcr: statusLabel.text, clicksBefore },
    );
  }

  // cua: same default space, coordinate click, readText in that space, zoom, jpeg, refusal.
  await ok(after, "js", {
    code: `var perception = await cua.getApp(${JSON.stringify(app)});`,
  });
  const cuaSize = JSON.parse(
    jsOutput(
      await ok(after, "js", {
        code: "var shot = Buffer.from(await perception.getScreenshot({emit:false})); nodeRepl.write(JSON.stringify({width: shot.readUInt32BE(16), height: shot.readUInt32BE(20)}));",
      }),
    ),
  ) as { width: number; height: number };
  check(
    "cua getScreenshot uses the same default size",
    cuaSize.width === meta.pixelWidth && cuaSize.height === meta.pixelHeight,
    { cuaSize, meta },
  );
  const readText = JSON.parse(
    jsOutput(
      await ok(after, "js", {
        code: "var text = await perception.readText({emit:false}); nodeRepl.write(JSON.stringify(text.lines.filter((line) => line.text === 'Increment').map((line) => line.center)));",
      }),
    ),
  ) as [number, number][];
  check(
    "cua readText reports text in the screenshot's scaled pixels",
    readText.length === 1 &&
      Math.abs(readText[0][0] - ocrX) < 10 &&
      Math.abs(readText[0][1] - ocrY) < 10,
    { readText, ocr: [ocrX, ocrY] },
  );
  const cuaClicks = (await fixtureState()).clicks;
  await ok(after, "js", {
    code: `await perception.getScreenshot({emit:false}); await perception.click([${ocrX}, ${ocrY}]); await perception.getAXState({emit:false});`,
  });
  await until(
    fixtureState,
    (value) => value.clicks === cuaClicks + 1,
    "cua click at a scaled-screenshot pixel",
  );
  check("cua click([x,y]) maps scaled pixels to the button", true);
  const cuaZoom = Buffer.from(
    jsOutput(
      await ok(after, "js", {
        code: `await perception.getScreenshot({emit:false}); var zoomed = await perception.zoom([${zoomRegion.x}, ${zoomRegion.y}, ${zoomRegion.width}, ${zoomRegion.height}], {emit:false}); nodeRepl.write(Buffer.from(zoomed).toString("base64"));`,
      }),
    ),
    "base64",
  );
  const cuaZoomPath = resolve(dir, "after-cua-zoom.png");
  await writeFile(cuaZoomPath, cuaZoom);
  check(
    "cua zoom returns the full-density region",
    validateImage(cuaZoom).width === zoomMeta.pixelWidth &&
      ocr(cuaZoomPath).some((line) => line.text.includes("Increment")),
    validateImage(cuaZoom),
  );
  const cuaJpeg = jsOutput(
    await ok(after, "js", {
      code: `var j = Buffer.from(await perception.getScreenshot({emit:false, format:"jpeg"})); nodeRepl.write(j.subarray(0, 2).toString("hex"));`,
    }),
  );
  const cuaBad = await after.call("js", {
    code: "await perception.getScreenshot({emit:false, maxLongEdge: 10});",
  });
  check(
    "cua passes jpeg through and refuses invalid options",
    cuaJpeg === "ffd8" &&
      JSON.stringify(cuaBad.content).includes("maxLongEdge"),
    { cuaJpeg, cuaBad: cuaBad.content },
  );

  // Compact observations: text ids are real targets; structuredContent keeps the full JSON.
  const textReply = await observe(after);
  const text = textOf(textReply.reply);
  await writeFile(resolve(dir, "observe-text.txt"), `${text}\n`);
  await writeFile(
    resolve(dir, "observe-interactive.txt"),
    `${textOf(interactive.reply)}\n`,
  );
  await writeFile(resolve(dir, "observe-json.json"), textOf(json.reply));
  await writeFile(resolve(dir, "find.txt"), `${textOf(found)}\n`);
  const idMatch = text.match(/\[(\d+)\] AXButton "Increment"/);
  check(
    "text observation lists the button with its id and the observationId",
    !!idMatch &&
      text.includes(`observationId=${textReply.state.observationId}`) &&
      textReply.state.elements.every(
        (element) => "depth" in element && "secure" in element,
      ),
    text.slice(0, 600),
  );
  assert.ok(idMatch);
  const idClicks = (await fixtureState()).clicks;
  await ok(after, "macos_click", {
    observationId: textReply.state.observationId,
    elementId: idMatch[1],
  });
  await until(
    fixtureState,
    (value) => value.clicks === idClicks + 1,
    "click by an id read from the text form",
  );
  const interactiveText = textOf(interactive.reply);
  const interactiveElements =
    (interactive.reply.structured?.data as unknown as Observation | undefined)
      ?.elements ?? [];
  check(
    "interactive filter keeps controls and drops static text",
    !interactiveText.includes("AXStaticText") &&
      interactiveText.includes('AXButton "Increment"') &&
      interactiveElements.every((element) => isInteractive(element)) &&
      interactiveElements.length < textReply.state.elements.length,
    { shown: interactiveElements.length, all: textReply.state.elements.length },
  );
  const compact = JSON.parse(textOf(json.reply)) as {
    data: { elements: Record<string, unknown>[] };
  };
  check(
    "json form omits default-valued fields",
    compact.data.elements.every(
      (element) =>
        !("depth" in element) &&
        element.secure !== false &&
        element.description !== "" &&
        element.enabled !== true,
    ) && compact.data.elements.some((element) => element.secure === true),
    compact.data.elements.slice(0, 5),
  );
  const paired = await ok(after, "macos_observe", {
    app,
    includeScreenshot: true,
    image: { maxLongEdge: 800, format: "jpeg" },
  });
  const pairedInfo = validateImage(imageOf(paired).bytes);
  check(
    "observe includeScreenshot honours image options and describes the image",
    pairedInfo.mimeType === "image/jpeg" &&
      Math.max(pairedInfo.width, pairedInfo.height) <= 800 &&
      textOf(paired).includes("screenshot window"),
    { pairedInfo, text: textOf(paired).slice(0, 400) },
  );
  const ocrObserve = await ok(after, "macos_observe", { app, text: "ocr" });
  check(
    "text form includes OCR lines with click ids",
    /OCR .*\n\[t[^\]]+\] @/.test(textOf(ocrObserve)) &&
      textOf(ocrObserve).includes('"Increment"'),
    textOf(ocrObserve).slice(-600),
  );

  const waited = rows.find(
    (row) => row.build === "after" && row.step === "wait with observation",
  );
  const waitReply = await ok(after, "macos_wait", {
    app,
    conditions: [
      {
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Increment" },
      },
    ],
    timeoutMs: 3000,
  });
  const waitData = waitReply.structured?.data as {
    observation?: { elements?: unknown[] };
  };
  check(
    "macos_wait returns its observation in text form, full JSON in structuredContent",
    textOf(waitReply).includes("\nobservation:\n") &&
      textOf(waitReply).includes('AXButton "Increment"') &&
      (waitData.observation?.elements?.length ?? 0) > 0 &&
      (waited?.contentTextBytes ?? Infinity) < (waited?.structuredBytes ?? 0),
    { text: textOf(waitReply).slice(0, 300), waited },
  );

  // Find: substring, limits, no match, no criteria.
  const statusFind = await ok(after, "macos_find", { app, text: "clicks:" });
  const manyButtons = await ok(after, "macos_find", {
    app,
    role: "AXButton",
    limit: 1,
  });
  const nothing = await ok(after, "macos_find", {
    app,
    title: "zz-no-such-control",
  });
  const noCriteria = await fails(after, "macos_find", { app });
  const statusData = statusFind.structured?.data as { total: number };
  const manyData = manyButtons.structured?.data as {
    total: number;
    matches: unknown[];
  };
  const nothingData = nothing.structured?.data as {
    total: number;
    observationId: string;
  };
  check(
    "find matches substrings, honours limit, reports no match as a result",
    statusData.total >= 1 &&
      manyData.total > 1 &&
      manyData.matches.length === 1 &&
      nothingData.total === 0 &&
      typeof nothingData.observationId === "string" &&
      noCriteria.code === undefined,
    { statusData, manyData, nothingData, noCriteria },
  );

  // A spreadsheet-sized container is read to 150 children first, so the rest of the window fits
  // in the limit (OSWorld 1334ca3e: Calc's cells hid its status bar); rows stay in tree order.
  await command("gridwindow");
  const gridWindow = (
    (await until(
      fixtureState,
      (value) => Number((value as { gridWindow?: number }).gridWindow) > 0,
      "grid window",
    )) as unknown as { gridWindow: number }
  ).gridWindow;
  try {
    const grid = await ok(after, "macos_observe", {
      app,
      windowId: gridWindow,
    });
    const data = grid.structured?.data as unknown as {
      truncated: boolean;
      elements: {
        elementId: string;
        role: string;
        title?: string;
        parent?: string;
      }[];
    };
    const elements = data.elements;
    const table = elements.find((item) => item.role === "AXTable");
    const cells = elements.filter((item) => item.parent === table?.elementId);
    const afterGrid = elements.findIndex(
      (item) => item.role === "AXButton" && item.title === "After Grid",
    );
    const lastCell = Math.max(...cells.map((cell) => elements.indexOf(cell)));
    const lines = textOf(grid).split("\n");
    const buttonLine =
      lines.find((line) => line.includes('"After Grid"')) ?? "";
    const tableLine = lines.find((line) => line.includes("AXTable")) ?? "";
    const indent = (line: string) => line.length - line.trimStart().length;
    check(
      "a 600-cell grid leaves room for the controls after it, in tree order",
      afterGrid > lastCell &&
        cells.length >= 150 &&
        data.truncated === true &&
        buttonLine !== "" &&
        indent(buttonLine) === indent(tableLine),
      {
        cells: cells.length,
        afterGrid,
        lastCell,
        truncated: data.truncated,
        buttonLine,
        tableLine,
      },
    );
  } finally {
    await command("closegrid");
  }

  // A large window: the default stays within the limits while the source exceeds them.
  await command("resize 1280 800");
  await Bun.sleep(800);
  await common(after, "after", "large");
  const large = await ok(after, "macos_screenshot", { app, windowId });
  const largeMeta = metaOf<ImageMeta>(large);
  check(
    "a large window is downscaled to the default limits",
    largeMeta.sourcePixelWidth * largeMeta.sourcePixelHeight > 1150000 &&
      largeMeta.pixelWidth * largeMeta.pixelHeight <= 1150000 &&
      Math.max(largeMeta.pixelWidth, largeMeta.pixelHeight) <= 1568,
    largeMeta,
  );
  await measure(
    after,
    "after",
    "screenshot large, full density",
    "macos_screenshot",
    { app, windowId, ...legacy },
  );
  await measure(
    after,
    "after",
    "screenshot large, jpeg 80",
    "macos_screenshot",
    { app, windowId, format: "jpeg" },
  );
  await command("resize 680 640");
  await Bun.sleep(800);
  status = "passed";
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  if (String(error).includes("screen_recording_consent_required")) {
    status = "blocked";
    blockedReason =
      "macOS Screen Recording confirmation is pending (screen_recording_consent_required); only the user can answer it.";
  } else if (status !== "blocked") status = "failed";
  console.error(error);
} finally {
  for (const session of sessions) {
    await session
      .call("turn_ended", {})
      .catch(() => {})
      .finally(() => session.client.close().catch(() => {}));
  }
  await queryWorker("shutdown_if_idle", testSocket).catch(() => {});
  await removeStoppedSocket(
    testSocket,
    () => queryWorker("permissions", testSocket),
    5000,
  ).catch(() => false);
  fixture?.kill();
  try {
    assertUserFocusKept(focusAtStart, "perception");
  } catch (error) {
    checks.push({
      name: "no test app took the user's focus",
      passed: false,
      detail: String(error),
    });
    if (status === "passed") status = "failed";
  }
}

// Before/after table: the same step from each build, or the before-equivalent request.
function pick(build: Row["build"], step: string) {
  return rows.find((row) => row.build === build && row.step === step);
}
const pairs: [string, Row | undefined, Row | undefined][] = [
  [
    "observe (fixture)",
    pick("before", "observe default"),
    pick("after", "observe default"),
  ],
  [
    "observe, interactive",
    pick("before", "observe default"),
    pick("after", "observe default, interactive"),
  ],
  [
    "find one element",
    pick("before", "observe default"),
    pick("after", "find Increment"),
  ],
  [
    "screenshot 680×640 pt",
    pick("before", "screenshot default") ??
      pick("after", "screenshot default, full density"),
    pick("after", "screenshot default"),
  ],
  [
    "screenshot 1280×800 pt",
    pick("before", "screenshot large") ??
      pick("after", "screenshot large, full density"),
    pick("after", "screenshot large"),
  ],
  [
    "screenshot 1280×800 pt, jpeg",
    pick("before", "screenshot large") ??
      pick("after", "screenshot large, full density"),
    pick("after", "screenshot large, jpeg 80"),
  ],
  [
    "observe + screenshot 680×640 pt",
    pick("before", "observe+screenshot default"),
    pick("after", "observe+screenshot default"),
  ],
];
const clientSteps = [
  "permissions",
  "wait with observation",
  "observe default",
  "observe+screenshot default",
  "find Increment",
];
const clientCell = (row?: Row) =>
  row
    ? `${row.forwarded.claudeCode} / ${row.forwarded.codex} / ${row.forwarded.wholeResult}`
    : "n/a";
const shapeSteps = [
  "permissions",
  "observe default",
  "observe+screenshot default",
  "screenshot default",
  "find Increment",
];
const tokens = (row: Row | undefined, client: keyof Row["forwarded"]) =>
  row ? String(row.forwarded[client]) : "n/a";
const cell = (row?: Row) =>
  row
    ? `${row.contentTextBytes + row.imageBytes} B, ${row.pixels ? `${row.width}×${row.height} px, ` : ""}~${row.estimatedTokens} tok, ${row.ms} ms`
    : "n/a";
const summary = [
  `# Perception budget E2E (${status})`,
  "",
  `Baseline: ${process.env.MACOS_COMPUTER_USE_BASELINE ?? "none (before = before-equivalent requests on this build)"}`,
  "",
  "| Step | Before | After |",
  "| --- | --- | --- |",
  ...pairs.map(
    ([name, before, after]) => `| ${name} | ${cell(before)} | ${cell(after)} |`,
  ),
  "",
  "Estimated tokens each client's model receives by default (auto), per client:",
  "",
  "| Step | Claude Code before | after | Codex before | after (auto) | Executor script returning the whole result, before | after (via gateway) |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...shapeSteps.map(
    (step) =>
      `| ${step} | ${tokens(pick("before", step), "claudeCode")} | ${tokens(pick("after", step), "claudeCode")} | ${tokens(pick("before", step), "codex")} | ${tokens(pick("after-codex", step), "codex")} | ${tokens(pick("before", step), "wholeResult")} | ${tokens(pick("after-gateway", step), "wholeResult")} |`,
  ),
  "",
  "Same, as Claude Code / Codex / whole result per build and setting:",
  "",
  "| Step | Before | After (default) | After (structuredContent off) |",
  "| --- | --- | --- | --- |",
  ...clientSteps.map(
    (step) =>
      `| ${step} | ${clientCell(pick("before", step))} | ${clientCell(pick("after", step))} | ${clientCell(pick("after-off", step))} |`,
  ),
  "",
  "| Catalog | Tools | Wire bytes | Model-facing bytes | ~Tokens |",
  "| --- | --- | --- | --- | --- |",
  ...catalogs.map(
    (entry) =>
      `| ${entry.label} | ${entry.count} | ${entry.wireBytes} | ${entry.modelFacingBytes} | ${entry.estimatedTokens} |`,
  ),
  "",
  "Bytes are content text plus decoded image bytes (base64 on the wire is 4/3 of the image).",
  "Tokens: text/4 plus width×height/750 per image; the API downsizes images above its limits.",
].join("\n");
await writeFile(resolve(dir, "summary.md"), `${summary}\n`);
await writeFile(
  resolve(dir, "results.json"),
  `${JSON.stringify({ status, blockedReason, failure, checks, catalogs, rows }, null, 2)}\n`,
);
console.log(summary);
console.log(
  `\n${checks.filter((entry) => entry.passed).length}/${checks.length} checks passed; artifacts in ${dir}`,
);
process.exit(status === "passed" ? 0 : status === "blocked" ? 2 : 1);
