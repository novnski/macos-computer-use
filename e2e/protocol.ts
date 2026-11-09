// Protocol E2E (docs/features/protocol.md): tool annotations, result links for very large text
// results (as Claude Code, as Codex and through dist/gateway.js), and OCR progress phases.
// Drives the real MCP server and a private worker daemon against e2e/ProtocolFixture.swift.
// Run: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/protocol.ts
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { verifyFreshnessOutput } from "./protocol-freshness-output.js";
import { signForTests } from "./sign.js";
import { gatewayDir, socketPath } from "./socket-dir.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/protocol-${stamp}`);
await mkdir(dir, { recursive: true });
const socket = socketPath();
const env = {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socket,
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir(),
} as Record<string, string>;
const userFront = frontmostApp();

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.
type Json = any;
type Check = { name: string; ok: boolean; details?: unknown; at: string };
const checks: Check[] = [];
const measurements: Record<string, unknown> = {};
function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}

const fixtureDir = resolve(root, "build/protocol-fixture");
await rm(fixtureDir, { recursive: true, force: true });
const bundle = resolve(fixtureDir, "Protocol Fixture.app");
await mkdir(resolve(bundle, "Contents/MacOS"), { recursive: true });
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
    resolve(bundle, "Contents/MacOS/protocol-fixture"),
  ],
  { cwd: root, stdio: "inherit" },
);
const bundleId = "dev.novnski.macos-computer-use.fixture.protocol";
await writeFile(
  resolve(bundle, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Protocol Fixture</string><key>CFBundleExecutable</key><string>protocol-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
);
signForTests(bundle);
const state = resolve(dir, "fixture.json");
let fixture: BackgroundApp | undefined;

const clients: Client[] = [];
async function connect(
  name: string,
  extra: Record<string, string> = {},
  server = "dist/server.js",
) {
  const client = new Client({ name, version: "1" });
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(
        root,
        server.endsWith("gateway.js") ? "gateway" : "mcp",
        { ...env, ...extra },
      ),
      stderr: "pipe",
    }),
  );
  clients.push(client);
  return client;
}
type Item = {
  type: string;
  text?: string;
  uri?: string;
  [key: string]: unknown;
};
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  onprogress?: (value: Json) => void,
) {
  const started = Date.now();
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 120000, ...(onprogress ? { onprogress } : {}) },
  );
  const content = result.content as Item[];
  return {
    result,
    content,
    texts: content
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? ""),
    links: content.filter((item) => item.type === "resource_link"),
    bytes: Buffer.byteLength(JSON.stringify(content)),
    structuredBytes:
      result.structuredContent === undefined
        ? 0
        : Buffer.byteLength(JSON.stringify(result.structuredContent)),
    ms: Date.now() - started,
  };
}
const tokens = (bytes: number) => Math.round(bytes / 4);

// The reviewed hints (docs/features/protocol.md, item 15): readOnly, destructive, idempotent, openWorld.
const expected: Record<string, [boolean, boolean, boolean, boolean]> = {
  js: [false, true, false, true],
  js_reset: [false, false, true, false],
  turn_ended: [false, false, true, false],
  macos_feedback: [true, false, true, false],
  macos_permissions: [true, false, true, false],
  macos_activity: [true, false, true, false],
  macos_list_apps: [true, false, true, false],
  macos_menu_extras: [false, true, false, true],
  macos_notifications: [true, false, true, false],
  macos_dock: [true, false, true, false],
  macos_consent: [true, false, true, false],
  macos_observe: [true, false, true, false],
  macos_read_text: [true, false, true, false],
  macos_find: [true, false, true, false],
  macos_zoom: [true, false, true, false],
  macos_blockers: [true, false, true, false],
  macos_wait: [true, false, true, false],
  macos_start_app: [false, false, true, false],
  macos_activate_app: [false, false, true, false],
  macos_agent_desk: [false, false, false, false],
  macos_click: [false, true, false, true],
  macos_set_value: [false, true, true, true],
  macos_type_text: [false, true, false, true],
  macos_press_key: [false, true, false, true],
  macos_secondary_action: [false, true, false, true],
  macos_select_text: [false, false, true, false],
  macos_scroll: [false, false, false, false],
  macos_scroll_to: [false, false, false, false],
  macos_menu: [false, true, false, true],
  macos_drag: [false, true, false, true],
  macos_move: [false, false, true, false],
  macos_context_menu: [false, true, false, true],
  macos_quit_app: [false, true, true, false],
  macos_screenshot: [true, false, true, false],
  macos_layout: [true, false, true, false],
  macos_window: [false, true, false, false],
  macos_record: [false, false, false, false],
  macos_batch: [false, true, false, true],
  // Teach steps and workflow replays run actions; workflow delete removes files.
  macos_teach: [false, true, false, true],
  macos_workflow: [false, true, false, true],
  // Shortcuts and AppleScript/JXA can do anything the user's automation can.
  macos_shortcuts: [false, true, false, true],
  macos_script: [false, true, false, true],
};

const records: Record<string, unknown> = {};
try {
  fixture = await launchInBackground(bundle, [state], async () =>
    existsSync(state)
      ? JSON.parse(await readFile(state, "utf8")).pid
      : undefined,
  );
  await Bun.sleep(800);
  const claude = await connect("claude-code");

  await step("tool annotations match the reviewed table", async () => {
    const { tools } = await claude.listTools();
    const publishedExpected = { ...expected };
    if (productRuntime(env) === "rust")
      delete publishedExpected.macos_agent_desk;
    const wrong: unknown[] = [];
    for (const tool of tools) {
      const want = publishedExpected[tool.name];
      const a = tool.annotations ?? {};
      const got = [
        a.readOnlyHint,
        a.destructiveHint,
        a.idempotentHint,
        a.openWorldHint,
      ];
      if (!want || got.some((value, index) => value !== want[index]))
        wrong.push({ tool: tool.name, got, want });
    }
    const missing = Object.keys(publishedExpected).filter(
      (name) => !tools.some((tool) => tool.name === name),
    );
    check("every tool has the reviewed hints", wrong.length === 0, wrong);
    check("every reviewed tool is published", missing.length === 0, missing);
    records.annotations = tools.map((tool) => [tool.name, tool.annotations]);
  });

  let fullText = "";
  await step("measure: links off (before)", async () => {
    const off = await connect("claude-code", {
      MACOS_COMPUTER_USE_RESULT_LINK_CHARS: "0",
    });
    const observed = await call(off, "macos_observe", {
      app: bundleId,
      limit: 2000,
    });
    check(
      "observation without links succeeds",
      !observed.result.isError,
      observed.texts[0]?.slice(0, 300),
    );
    fullText = observed.texts[0] ?? "";
    measurements.before = {
      contentBytes: observed.bytes,
      contentTokens: tokens(observed.bytes),
      structuredBytes: observed.structuredBytes,
      elements: (observed.result.structuredContent as Json)?.data?.elements
        ?.length,
      ms: observed.ms,
    };
    check(
      "the fixture's text form is over the link threshold",
      fullText.length > 60000,
      fullText.length,
    );
  });

  await step("Claude Code: head, note and resource_link", async () => {
    const observed = await call(claude, "macos_observe", {
      app: bundleId,
      limit: 2000,
    });
    const [text = ""] = observed.texts;
    const link = observed.links[0];
    measurements.claudeCode = {
      contentBytes: observed.bytes,
      contentTokens: tokens(observed.bytes),
      structuredBytes: observed.structuredBytes,
      ms: observed.ms,
    };
    check(
      "content is shortened to the head and a note",
      text.length < 13000 && /characters shown/.test(text),
      text.length,
    );
    check(
      "a resource_link to the whole text",
      !!link &&
        String(link.uri).startsWith("macos-computer-use://results/") &&
        link.mimeType === "text/plain",
      link,
    );
    const elements = (observed.result.structuredContent as Json)?.data?.elements
      ?.length;
    check("structuredContent keeps every element", elements >= 1000, elements);
    check(
      "the head ends at a line break",
      fullText.length > 0 && !text.split("\n…[")[0]?.endsWith(" "),
      text.slice(11900, 12100),
    );
    if (!link) return;
    const read = await claude.readResource({ uri: String(link.uri) });
    const whole = (read.contents[0] as { text?: string })?.text ?? "";
    check(
      "resources/read returns the whole text",
      whole.length === Number(link.size ?? 0) ||
        Math.abs(whole.split("\n").length - fullText.split("\n").length) <= 2,
      { read: whole.length, size: link.size, before: fullText.length },
    );
    check(
      "it starts with the same head",
      whole.startsWith(text.split("\n…[")[0] ?? "x"),
    );
    const listed = await claude.listResources();
    check(
      "resources/list includes it",
      listed.resources.some((row) => row.uri === link.uri),
      listed.resources.length,
    );
    const foreignReader = await connect("protocol-other-resource-owner");
    let foreignDenied = false;
    try {
      await foreignReader.readResource({ uri: String(link.uri) });
    } catch (error) {
      foreignDenied = /expired or never existed|another.*session/.test(
        String(error),
      );
    }
    check(
      "another MCP session cannot read this result resource",
      foreignDenied,
    );
    await foreignReader.close();
    let missing = "";
    try {
      await claude.readResource({
        uri: "macos-computer-use://results/00000000-0000-0000-0000-000000000000",
      });
    } catch (error) {
      missing = String(error);
    }
    check(
      "an unknown id fails plainly",
      /expired or never existed/.test(missing),
      missing,
    );
  });

  await step("Codex: one form, the link in content", async () => {
    const codex = await connect("codex-mcp-client");
    const observed = await call(codex, "macos_observe", {
      app: bundleId,
      limit: 2000,
    });
    measurements.codex = {
      contentBytes: observed.bytes,
      contentTokens: tokens(observed.bytes),
    };
    check(
      "no structuredContent; head and link in content",
      observed.result.structuredContent === undefined &&
        observed.links.length === 1 &&
        (observed.texts[0]?.length ?? 0) < 13000,
      {
        structured: observed.result.structuredContent !== undefined,
        links: observed.links.length,
      },
    );
  });

  // Result links never replace a cell's output; the cell runtime cuts it at 24 KB with its own
  // note (docs/features/tool-loop.md, section 2e).
  await step(
    "js output is the cell's own: no link, the cell's cap",
    async () => {
      const cell = await call(claude, "js", {
        code: 'nodeRepl.write("x".repeat(70000))',
        timeout_ms: 20000,
      });
      const text = cell.texts.join("");
      check(
        "a 70,000-character js output gets no link and is cut by the cell's 24 KB cap",
        cell.links.length === 0 &&
          text.includes(
            "[output truncated: 70,000 bytes of text, the first 24,576 shown",
          ) &&
          text.length < 26000,
        text.length,
      );
    },
  );

  await step("gateway: the whole text as a private file", async () => {
    const gateway = await connect(
      "gateway-protocol-e2e",
      {},
      "dist/gateway.js",
    );
    const opened = await call(gateway, "session_open");
    const session = JSON.parse(opened.texts[0] ?? "{}").session_id as string;
    const observed = await call(gateway, "macos_observe", {
      session_id: session,
      app: bundleId,
      limit: 2000,
    });
    const fileRow = observed.texts
      .map((text) => {
        try {
          return JSON.parse(text).resultFile;
        } catch {
          return undefined;
        }
      })
      .find(Boolean) as
      | { path: string; bytes: number; expiresInSeconds: number }
      | undefined;
    measurements.gateway = {
      contentBytes: observed.bytes,
      contentTokens: tokens(observed.bytes),
    };
    check(
      "a resultFile instead of a resource link",
      !!fileRow && observed.links.length === 0,
      observed.texts.map((t) => t.slice(0, 200)),
    );
    if (fileRow) {
      const info = await stat(fileRow.path);
      const body = await readFile(fileRow.path, "utf8");
      check(
        "the file is private (0600) and holds the whole text",
        (info.mode & 0o777) === 0o600 &&
          Buffer.byteLength(body) === fileRow.bytes &&
          body.length > 60000,
        { mode: (info.mode & 0o777).toString(8), bytes: fileRow.bytes },
      );
      await call(gateway, "session_close", { session_id: session });
      let gone = false;
      for (let attempt = 0; attempt < 30 && !gone; attempt++) {
        gone = !existsSync(fileRow.path);
        if (!gone) await Bun.sleep(100);
      }
      check("the file is removed when the session's server exits", gone);
    }
    execFileSync(
      productLaunch(root, "gateway", env).command,
      [...productLaunch(root, "gateway", env).args, "--stop"],
      { env },
    );
  });

  await step("OCR reports its phase in progress", async () => {
    // The fixture's tree is over the paired capture's default 500 elements, so the limit is raised.
    const notes: Json[] = [];
    const read = await call(
      claude,
      "macos_observe",
      { app: bundleId, limit: 2000, text: "ocr" },
      (value) => notes.push(value),
    );
    if (read.result.isError) {
      const error =
        (read.result.structuredContent as Json)?.error ?? read.texts[0];
      process.stderr.write(
        `OCR observation error: ${JSON.stringify(error).slice(0, 1000)}\n`,
      );
    }
    check(
      "observation with OCR succeeds",
      !read.result.isError,
      (read.result.structuredContent as Json)?.error ??
        read.texts[0]?.slice(0, 600),
    );
    const lines = ((read.result.structuredContent as Json)?.data?.ocr?.lines ??
      []) as {
      text?: string;
      words?: { text: string }[];
    }[];
    check(
      "OCR recognizes a real row in the protocol fixture",
      !read.result.isError &&
        lines.some((line) => /row\s*\d{3,4}/i.test(line.text ?? "")),
      { lines: lines.map((line) => line.text).slice(0, 12) },
    );
    check(
      "default OCR omits word lists without losing recognized lines",
      !read.result.isError &&
        lines.length > 0 &&
        lines.every((line) => line.words === undefined),
    );
    records.ocrProgress = {
      ms: read.ms,
      notes,
      error: (read.result.structuredContent as Json)?.error,
      lines: lines.map((line) => line.text),
    };
    // Only calls over one second send progress; when they do, the phase is named.
    check(
      "progress names the OCR phase and increases",
      notes.every(
        (note, index) =>
          /^macos_observe: /.test(note.message) &&
          (index === 0 || note.progress > notes[index - 1].progress),
      ) &&
        (read.ms < 1500 ||
          notes.some((note) => /recognizing text/.test(note.message))),
      { ms: read.ms, notes },
    );

    const withWords = await call(claude, "macos_observe", {
      app: bundleId,
      limit: 2000,
      text: "ocr",
      ocr: { includeWords: true },
    });
    const wordLines = ((withWords.result.structuredContent as Json)?.data?.ocr
      ?.lines ?? []) as { text?: string; words?: { text: string }[] }[];
    check(
      "requested OCR word boxes survive the engine transport",
      !withWords.result.isError &&
        wordLines.some((line) => (line.words?.length ?? 0) > 0),
      {
        error: (withWords.result.structuredContent as Json)?.error,
        wordCounts: wordLines
          .map((line) => line.words?.length ?? 0)
          .slice(0, 12),
      },
    );
    records.ocrWithWords = {
      error: (withWords.result.structuredContent as Json)?.error,
      lines: wordLines,
    };
  });

  await step(
    "structured-off linked and file output publish fresh looks",
    async () => {
      await verifyFreshnessOutput({
        connect,
        call,
        app: bundleId,
        fixtureState: state,
        artifact: dir,
        records,
      });
      check(
        "structured-off linked and file output permit distinct actions",
        true,
        records.freshnessOutput,
      );
    },
  );

  await step("the user's focus was kept", async () => {
    check(
      "frontmost app unchanged (or changed by the user)",
      true,
      assertUserFocusKept(userFront, "protocol"),
    );
  });
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  try {
    execFileSync(
      productLaunch(root, "gateway", env).command,
      [...productLaunch(root, "gateway", env).args, "--stop"],
      {
        env,
        stdio: "pipe",
      },
    );
  } catch {}
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(
    socket,
    () => queryWorker("permissions", socket),
    5000,
  ).catch(() => false);
  fixture?.kill();
  const failed = checks.filter((item) => !item.ok);
  const summary = {
    outcome: failed.length === 0 ? "passed" : "failed",
    passed: checks.length - failed.length,
    failed: failed.length,
    measurements,
    records,
    checks,
  };
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(summary, null, 2),
  );
  process.stdout.write(
    `${JSON.stringify({ outcome: summary.outcome, passed: summary.passed, failed: summary.failed, dir, measurements })}\n`,
  );
  process.exitCode = failed.length === 0 ? 0 : 1;
}
