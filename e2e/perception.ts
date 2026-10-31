import {
  app,
  cell,
  centre,
  clientCell,
  forwarded,
  imageOf,
  jsOutput,
  metaOf,
  textOf,
  tokens,
  until,
} from "./perception-support.js";

export {
  app,
  cell,
  centre,
  clientCell,
  forwarded,
  imageOf,
  jsOutput,
  metaOf,
  textOf,
  tokens,
  until,
};

import type {
  Box,
  Content,
  Element,
  ImageMeta,
  Observation,
  Reply,
  Row,
  Session,
  Structured,
  ZoomMeta,
} from "./perception-support.js";

export type {
  Box,
  Content,
  Element,
  ImageMeta,
  Observation,
  Reply,
  Row,
  Session,
  Structured,
  ZoomMeta,
};

// Repeat: bun run build && bun run e2e:perception
// Before numbers from an older build: MACOS_COMPUTER_USE_BASELINE=<checkout containing dist/ and
// build/macOS Computer Use Worker.app> bun run e2e:perception
// Real MCP over stdio, the AppKit fixture, ScreenCaptureKit pixels, and Vision OCR of the images the
// server returned (docs/features/perception-budget.md). Records bytes, pixels, estimated tokens and
// wall time per call into artifacts/perception-<time>/.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { validateImage } from "../src/images.js";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
} from "./focus-guard.js";
import { phase1 } from "./perception-phase-01.js";
import { phase2 } from "./perception-phase-02.js";
import { phase3 } from "./perception-phase-03.js";
import { phase4 } from "./perception-phase-04.js";
import { phase5 } from "./perception-phase-05.js";
import { socketPath } from "./socket-dir.js";
import { removeStoppedSocket } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(
  root,
  `artifacts/perception-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
export const testSocket = socketPath();

export const fixtureApp = resolve(root, "build/macOS Computer Use Fixture.app");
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

export const rows: Row[] = [];
export const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
export const catalogs: Record<string, unknown>[] = [];
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
  if (!passed)
    throw new Error(
      `${name}: ${JSON.stringify(detail ?? null).slice(0, 2000)}`,
    );
}
export const statePath = resolve(dir, "fixture.json");
export const fixtureState = async () =>
  JSON.parse(await readFile(statePath, "utf8")) as {
    pid: number;
    clicks: number;
  };
export const command = (value: string) => writeFile(`${statePath}.cmd`, value);

export function ocr(path: string): { text: string; box: Box }[] {
  const rows = JSON.parse(
    execFileSync(resolve(dir, "image-text"), [path, "--boxes"], {
      encoding: "utf8",
    }),
  ) as ({ text: string } & Box)[];
  return rows.map(({ text, ...box }) => ({ text, box }));
}

/** Separate MCP sessions over stdio share the private production worker daemon. */
export async function connect(
  serverPath: string,
  env: Record<string, string> = {},
  options: { name?: string; command?: string } = {},
) {
  const client = new Client({
    name: options.name ?? "perception-e2e",
    version: "1",
  });
  const transport = new StdioClientTransport({
    ...productLaunch(
      resolve(serverPath, "../.."),
      serverPath.endsWith("gateway.js") ? "gateway" : "mcp",
      {
        ...process.env,
        MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
        MACOS_COMPUTER_USE_SOCKET_PATH: testSocket,
        ...env,
      } as Record<string, string>,
    ),
    stderr: "pipe",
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

export async function ok(session: Session, name: string, args = {}) {
  const reply = await session.call(name, args);
  assert.equal(
    reply.isError,
    false,
    `${name} ${JSON.stringify(args)}: ${JSON.stringify(reply.structured ?? reply.content).slice(0, 2000)}`,
  );
  return reply;
}
/** A refused call: a tool error with its code, or an MCP argument-validation error (no code). */
export async function fails(session: Session, name: string, args: object) {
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

/** A js call's own output: the last text it wrote (documentation and state may come first). */

/** Runs one call `runs` times and records the median wall time and the last reply's sizes. */
export async function measure(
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

/** A server started with `env` must exit before serving, naming the variable. */
export async function refusesToStart(
  env: Record<string, string>,
  expected: string,
) {
  const transport = new StdioClientTransport({
    ...productLaunch(root, "mcp", { ...process.env, ...env } as Record<
      string,
      string
    >),
    stderr: "pipe",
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

export async function catalog(session: Session, label: string) {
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

export async function observe(
  session: Session,
  args: Record<string, unknown> = {},
) {
  const reply = await ok(session, "macos_observe", { app, ...args });
  return {
    reply,
    state: reply.structured?.data as unknown as Observation,
  };
}

/** The steps both builds support, with the arguments the baseline accepts. */
export async function common(
  session: Session,
  build: Row["build"],
  size: string,
) {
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

export const focusAtStart = frontmostApp();
export let fixture: BackgroundApp | undefined;
export let status: "passed" | "failed" | "blocked" = "failed";
export let blockedReason: string | undefined;
export let failure: string | undefined;
export const sessions: Session[] = [];
try {
  const { server, after, shapeWindow } = await phase1({
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    fixtureApp,
    statePath,
    fixtureState,
    root,
    connect,
    sessions,
    catalog,
    common,
    command,
    ok,
    get status() {
      return status;
    },
    set status(value) {
      status = value;
    },
    get blockedReason() {
      return blockedReason;
    },
    set blockedReason(value) {
      blockedReason = value;
    },
    check,
    fails,
    refusesToStart,
    measure,
    app,
    textOf,
    observe,
  });
  const { windowId, legacy, json, interactive, shot, meta } = await phase2({
    connect,
    server,
    sessions,
    catalog,
    ok,
    app,
    check,
    shapeWindow,
    root,
    textOf,
    dir,
    measure,
    common,
    after,
    metaOf,
    imageOf,
    fails,
  });
  const { found, zoomRegion, zoomMeta, cuaClicks } = await phase3({
    shot,
    dir,
    check,
    meta,
    ok,
    after,
    app,
    ocr,
    centre,
    measure,
    metaOf,
    imageOf,
    windowId,
    fails,
    fixtureState,
    until,
    jsOutput,
  });
  const { gridWindow } = await phase4({
    until,
    fixtureState,
    cuaClicks,
    check,
    jsOutput,
    ok,
    after,
    zoomRegion,
    dir,
    zoomMeta,
    ocr,
    observe,
    textOf,
    interactive,
    json,
    found,
    app,
    imageOf,
    rows,
    fails,
    command,
  });
  await phase5({
    ok,
    after,
    app,
    gridWindow,
    textOf,
    check,
    command,
    common,
    windowId,
    metaOf,
    measure,
    legacy,
    get status() {
      return status;
    },
    set status(value) {
      status = value;
    },
  });
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  if (String(error).includes("screen_recording_consent_required")) {
    status = "blocked";
    blockedReason =
      "macOS Screen Recording confirmation is pending (screen_recording_consent_required); only the user can answer it.";
  } else if ((status as "passed" | "failed" | "blocked") !== "blocked")
    status = "failed";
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
    if ((status as "passed" | "failed" | "blocked") === "passed")
      status = "failed";
  }
}

// Before/after table: the same step from each build, or the before-equivalent request.
export function pick(build: Row["build"], step: string) {
  return rows.find((row) => row.build === build && row.step === step);
}
export const pairs: [string, Row | undefined, Row | undefined][] = [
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
export const clientSteps = [
  "permissions",
  "wait with observation",
  "observe default",
  "observe+screenshot default",
  "find Increment",
];

export const shapeSteps = [
  "permissions",
  "observe default",
  "observe+screenshot default",
  "screenshot default",
  "find Increment",
];

export const summary = [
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
process.exit(
  (status as "passed" | "failed" | "blocked") === "passed"
    ? 0
    : (status as "passed" | "failed" | "blocked") === "blocked"
      ? 2
      : 1,
);
