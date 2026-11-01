// Rust Accessibility observation E2E. The existing AppKit Protocol Fixture supplies a large real
// tree; the guarded Rust MCP server must return a bounded metadata-only prefix without activation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-observe-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureDirectory = resolve(artifact, "Protocol Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/protocol-fixture",
);
const fixtureState = resolve(privateDirectory, "fixture.json");
const capturePath = resolve(artifact, "rust-window.png");
const imageText = resolve(artifact, "image-text");
const bundleId = "dev.novnski.macos-computer-use.fixture.protocol";
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/ProtocolFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Protocol Fixture</string><key>CFBundleExecutable</key><string>protocol-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
);
signForTests(fixtureDirectory);

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
const client = new Client({ name: "rust-observe-e2e", version: "1" });
let observation: Record<string, unknown> | undefined;
let repeatedObservation: Record<string, unknown> | undefined;
let interactiveObservation: Record<string, unknown> | undefined;
let captureMetadata: Record<string, unknown> | undefined;
let recognized: string[] = [];
let stderr = "";
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState)
        ? (JSON.parse(await readFile(fixtureState, "utf8")) as { pid: number })
            .pid
        : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    args: [],
    env: migrationProbeEnvironment({
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-observe-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-observe",
      MACOS_COMPUTER_USE_TASK_ID: "protocol-fixture-tree",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const result = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 80, max_depth: 8 },
    },
    { timeout: 30_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  assert.ok(
    text.startsWith(
      `Protocol Fixture (${bundleId}, pid ${fixture.pid}) observationId=`,
    ),
    `default output is the compact production text form: ${text.slice(0, 240)}`,
  );
  assert.doesNotThrow(() => JSON.stringify(result.structuredContent));
  const structured = result.structuredContent as
    | { ok?: boolean; data?: Record<string, unknown> }
    | undefined;
  assert.equal(structured?.ok, true);
  assert.ok(structured?.data, "structuredContent keeps the typed observation");
  observation = structured.data;
  await writeFile(
    resolve(artifact, "observation.json"),
    `${JSON.stringify(observation, null, 2)}\n`,
  );
  const app = observation.app as {
    pid: number;
    name: string;
    bundleId: string;
  };
  const elements = observation.elements as {
    elementId: string;
    depth: number;
    parent?: string;
    role: string;
    title?: string;
    value?: string;
    childCount: number;
    bounds?: { x: number; y: number; width: number; height: number };
  }[];
  assert.equal(app.pid, fixture.pid);
  assert.equal(app.name, "Protocol Fixture");
  assert.equal(app.bundleId, bundleId);
  assert.equal(observation.contentPolicy, "scalar_values_secure_redacted");
  assert.equal(observation.expiresInSeconds, 60);
  assert.ok(
    !Number.isNaN(Date.parse(String(observation.observedAt))),
    `observedAt is an ISO timestamp: ${String(observation.observedAt)}`,
  );
  assert.equal(elements.length, 80, "the configured node bound is enforced");
  assert.equal(
    observation.truncated,
    true,
    "the large fixture reports truncation",
  );
  assert.ok(
    elements.some((element) => element.role === "AXWindow"),
    "the real window is present",
  );
  const window = elements.find((element) => element.role === "AXWindow");
  assert.ok(
    window?.bounds && window.bounds.width >= 500 && window.bounds.height >= 400,
    `the window has a validated AX frame: ${JSON.stringify(window)}`,
  );
  assert.ok(
    elements.some((element) => element.title === "Protocol fixture"),
    "the real window title is present",
  );
  assert.ok(
    elements.some((element) =>
      element.value?.startsWith("Row 0001 protocol fixture"),
    ),
    "real fixture labels are read through Accessibility",
  );
  const firstLabel = elements.find((element) =>
    element.value?.startsWith("Row 0001 protocol fixture"),
  );
  assert.ok(
    firstLabel?.bounds &&
      firstLabel.bounds.width > 0 &&
      firstLabel.bounds.height > 0,
    `static text has a validated AX frame: ${JSON.stringify(firstLabel)}`,
  );
  assert.ok(
    elements.every(
      (element) =>
        !("id" in element) && !("parentId" in element) && !("frame" in element),
    ),
    "structured elements use production elementId/parent/bounds names",
  );
  const byId = new Map(elements.map((element) => [element.elementId, element]));
  for (const element of elements) {
    if (element.depth === 0) {
      assert.equal(element.parent, undefined);
      continue;
    }
    const parent = byId.get(element.parent ?? "");
    assert.ok(parent, `parent precedes child: ${JSON.stringify(element)}`);
    assert.equal(parent.depth, element.depth - 1);
    assert.ok(elements.indexOf(parent) < elements.indexOf(element));
  }
  const repeated = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: {
        app: bundleId,
        limit: 80,
        max_depth: 8,
        format: "json",
      },
    },
    { timeout: 30_000 },
  );
  const repeatedText =
    repeated.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(repeated.isError, false, repeatedText);
  const repeatedOutput = JSON.parse(repeatedText) as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(repeatedOutput.ok, true);
  repeatedObservation = repeatedOutput.data;
  const repeatedStructured = repeated.structuredContent as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(repeatedStructured.ok, true);
  assert.equal(
    repeatedStructured.data.observationId,
    repeatedObservation.observationId,
  );
  assert.ok(
    (
      repeatedStructured.data.elements as {
        depth?: number;
        secure?: boolean;
      }[]
    ).every(
      (element) =>
        typeof element.depth === "number" &&
        typeof element.secure === "boolean",
    ),
    "structuredContent keeps full typed element fields",
  );
  const repeatedElements = repeatedObservation.elements as typeof elements;
  assert.equal(
    repeatedElements.find((element) => element.title === "Protocol fixture")
      ?.elementId,
    window?.elementId,
  );
  assert.equal(
    repeatedElements.find((element) =>
      element.value?.startsWith("Row 0001 protocol fixture"),
    )?.elementId,
    firstLabel?.elementId,
  );
  const compactElements = repeatedOutput.data.elements as Record<
    string,
    unknown
  >[];
  assert.ok(
    compactElements.every(
      (element) =>
        !("depth" in element) &&
        element.secure !== false &&
        element.enabled !== true,
    ),
    "explicit JSON omits default-valued presentation fields",
  );

  const interactive = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: {
        app: bundleId,
        limit: 80,
        max_depth: 8,
        filter: "interactive",
      },
    },
    { timeout: 30_000 },
  );
  const interactiveText =
    interactive.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(interactive.isError, false, interactiveText);
  assert.match(interactiveText, /interactive elements \(1 of 80\):/);
  assert.ok(interactiveText.includes("AXWindow"));
  assert.ok(!interactiveText.includes("AXStaticText"));
  const interactiveOutput = interactive.structuredContent as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(interactiveOutput.ok, true);
  interactiveObservation = interactiveOutput.data;
  const interactiveElements = interactiveObservation.elements as {
    elementId: string;
    role: string;
  }[];
  assert.deepEqual(
    interactiveElements.map((element) => element.role),
    ["AXWindow"],
    "interactive filtering is presentation-only and keeps the window anchor",
  );
  assert.ok(
    Buffer.byteLength(interactiveText) <
      Buffer.byteLength(JSON.stringify(interactiveOutput)),
    "compact text is smaller than the full typed result",
  );
  const windows = interactiveObservation.windows as {
    windowId: number;
    title: string;
    bounds: { X: number; Y: number; Width: number; Height: number };
    onScreen: boolean;
  }[];
  assert.ok(windows.length >= 1, "the observation includes real app windows");
  assert.ok(windows[0].windowId > 0);
  assert.equal(windows[0].title, "Protocol fixture");
  assert.ok(windows[0].bounds.Width >= 500);
  assert.equal(typeof windows[0].onScreen, "boolean");
  const capture = await client.callTool(
    { name: "mcu_rust_screenshot", arguments: { app: bundleId } },
    { timeout: 30_000 },
  );
  const captureText =
    capture.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(capture.isError, false, captureText);
  captureMetadata = JSON.parse(captureText) as Record<string, unknown>;
  const image = capture.content.find((item) => item.type === "image") as
    | { data: string; mimeType: string }
    | undefined;
  assert.equal(image?.mimeType, "image/png");
  const png = Buffer.from(image?.data ?? "", "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(
    png.length > 10_000,
    `Rust capture is non-empty (${png.length} bytes)`,
  );
  await writeFile(capturePath, png);
  execFileSync(
    "xcrun",
    ["swiftc", "e2e/ImageText.swift", "-O", "-o", imageText],
    { cwd: root, stdio: "inherit" },
  );
  recognized = JSON.parse(
    execFileSync(imageText, [capturePath], { encoding: "utf8" }),
  ) as string[];
  assert.ok(
    recognized.some((line) => /protocol fixture label/i.test(line)),
    `Rust window capture contains real fixture pixels: ${JSON.stringify(recognized)}`,
  );
  assertUserFocusKept(userFront, "Rust observation");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

const trace = (await readFile(traceFile, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
assert.ok(
  trace.some(
    (event) =>
      event.event === "span_end" &&
      (event.fields as Record<string, unknown>)?.operation ===
        "engine.observe" &&
      (event.fields as Record<string, unknown>)?.elements === 80,
  ),
  "trace records the bounded native observation",
);
assert.ok(
  trace.some(
    (event) =>
      event.event === "span_end" &&
      (event.fields as Record<string, unknown>)?.operation ===
        "engine.capture" &&
      Number((event.fields as Record<string, unknown>)?.pngBytes) > 10_000,
  ),
  "trace records the Rust window capture without its pixels",
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      observation,
      repeatedObservation,
      interactiveObservation,
      captureMetadata,
      capturePath,
      recognized,
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust observe passed: ${artifact}`);
