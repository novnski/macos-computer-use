// Call benchmark and tool-schema footprint (docs/features/evaluation.md). Drives the real MCP
// server and a private signed worker daemon against the native fixture and records, per MCP call,
// wall time from request to reply, text and structuredContent bytes, image pixels and estimated
// tokens. Writes artifacts/bench-<label>-<stamp>/{result.json,summary.md}.
//
//   lock="$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh"
//   "$lock" bun e2e/bench.ts                          # this checkout, 5 repetitions
//   "$lock" bun e2e/bench.ts --checkout ../other-wt   # another checkout's dist/ and worker build
//   bun e2e/bench.ts --only schema                    # tools/list footprint only (no worker)
//   bun e2e/bench.ts --compare a/result.json b/result.json
//
// Flags: --repeat N, --checkout <dir>, --server <server.js>, --label <name>, --runtime node|bun,
// --only <scenario or prefix,...>, --out <dir>, --env KEY=VALUE (repeatable; passed to the server,
// e.g. --env MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off for a separate configuration).
// Performance gate: --gate <baseline result.json> after a run (exit 1 on a breach), or with
// --candidate <result.json> to gate a recorded run; --gate-noise <fraction> (default 0.05).
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { basename, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type FrontmostApp,
  frontmostApp,
} from "./focus-guard.js";
import {
  buildFixture,
  type RunningFixture,
  startFixture,
} from "./native-fixture.js";
import { type BenchResult, defaultBudgets, gate } from "./perf-gate.js";
import { socketPath } from "./socket-dir.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1];
  return argv.find((item) => item.startsWith(`--${name}=`))?.split("=")[1];
}

// ---------------------------------------------------------------- payload accounting
/** Fixed heuristic, stated in every artifact: ~4 UTF-8 bytes per text token. */
const bytesPerToken = 4;
/** Claude vision estimate: width × height / 750 after the client-side downscale. */
const imageProfiles = {
  legacy: { longEdge: 1568, pixels: 1_150_000, cap: 1600 },
  highRes: { longEdge: 2576, pixels: 3_750_000, cap: 4784 },
} as const;
type ImageInfo = {
  mimeType: string;
  bytes: number;
  base64Bytes: number;
  format: "png" | "jpeg" | "unknown";
  width?: number;
  height?: number;
};
function imageTokens(
  image: ImageInfo,
  profile: keyof typeof imageProfiles,
): number | undefined {
  if (!image.width || !image.height) return undefined;
  const { longEdge, pixels, cap } = imageProfiles[profile];
  const scale = Math.min(
    1,
    longEdge / Math.max(image.width, image.height),
    Math.sqrt(pixels / (image.width * image.height)),
  );
  const w = Math.floor(image.width * scale);
  const h = Math.floor(image.height * scale);
  return Math.min(cap, Math.ceil((w * h) / 750));
}
/**
 * What each client puts in front of the model, read from the clients' code (2026-10-16):
 * Claude Code forwards `content` (text and images) and ignores `structuredContent`; Codex sends
 * only the serialized `structuredContent` when it is present and drops `content`, images
 * included; Executor hands the whole CallToolResult to the agent's code, so this is an upper
 * bound (base64 image data counted as text) for code that returns the result unfiltered.
 */
const clientProfiles = ["claudeCode", "codex", "executor"] as const;
type ClientProfile = (typeof clientProfiles)[number];
const clientLabels: Record<ClientProfile, string> = {
  claudeCode: "Claude Code (content)",
  codex:
    "Codex (structuredContent if present, else content; the server serves codex-mcp-client content only when its catalog for that client has no output schemas)",
  executor: "Executor (whole result, upper bound)",
};
type Visible = { bytes: number; images: number; tokens: number };
/**
 * Whether the server under test serves Codex (clientInfo.name "codex-mcp-client") one form:
 * then Codex receives `content` (text and images), not structuredContent, whatever this bench's
 * own client receives (docs/features/perception-budget.md). Set from a probe before any call.
 */
let codexSingleForm = false;
/** Reads pixel size from a PNG IHDR or JPEG SOF header; anything else is "unknown". */
function inspectImage(mimeType: string, base64: string): ImageInfo {
  const data = Buffer.from(base64, "base64");
  const info: ImageInfo = {
    mimeType,
    bytes: data.length,
    base64Bytes: Buffer.byteLength(base64),
    format: "unknown",
  };
  if (
    data.length >= 24 &&
    data.readUInt32BE(0) === 0x89504e47 &&
    data.toString("ascii", 12, 16) === "IHDR"
  )
    return {
      ...info,
      format: "png",
      width: data.readUInt32BE(16),
      height: data.readUInt32BE(20),
    };
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < data.length && data[offset] === 0xff) {
      const marker = data[offset + 1];
      const length = data.readUInt16BE(offset + 2);
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isSof)
        return {
          ...info,
          format: "jpeg",
          height: data.readUInt16BE(offset + 5),
          width: data.readUInt16BE(offset + 7),
        };
      offset += 2 + length;
    }
  }
  return info;
}

type Content = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
};
type Sample = {
  scenario: string;
  tool: string;
  iteration: number;
  warmup: boolean;
  ok: boolean;
  errorCode?: string;
  /** First 300 characters of a failed call's text, for diagnosis. */
  errorText?: string;
  wallMs: number;
  textBytes: number;
  structuredBytes: number;
  images: ImageInfo[];
  tokens: {
    text: number;
    structured: number;
    imageLegacy: number;
    imageHighRes: number;
    /** What a client that forwards text and image content sees (high-res image estimate). */
    content: number;
  };
  /** Model-visible payload per client (high-res image estimate where images are forwarded). */
  visible: Record<ClientProfile, Visible>;
  elements?: number;
  truncated?: boolean;
  /** Per-phase ms from `_meta.timings` (server run with MACOS_COMPUTER_USE_TIMINGS=1). */
  timings?: Record<string, number>;
};
/**
 * Flattens `_meta.timings`: the server's wrapper layers, then per native request its round trip,
 * the worker's phases and two derived gaps (outside the worker's phases; outside native requests).
 */
function flattenTimings(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const timings = raw as Record<string, unknown>;
  const flat: Record<string, number> = {};
  for (const [key, value] of Object.entries(timings))
    if (typeof value === "number") flat[key] = value;
  const native = Array.isArray(timings.native)
    ? (timings.native as Record<string, unknown>[])
    : [];
  let roundTrips = 0;
  native.forEach((entry, index) => {
    const prefix = native.length > 1 ? `native${index}.` : "native.";
    const roundTrip = Number(entry.roundTripMs);
    if (Number.isFinite(roundTrip)) {
      flat[`${prefix}roundTripMs`] = roundTrip;
      roundTrips += roundTrip;
    }
    const worker = entry.worker as Record<string, unknown> | undefined;
    if (worker && typeof worker === "object") {
      for (const [key, value] of Object.entries(worker))
        if (typeof value === "number") flat[`${prefix}worker.${key}`] = value;
      if (Number.isFinite(roundTrip) && typeof worker.workerTotal === "number")
        flat[`${prefix}outsideWorkerMs`] =
          Math.round((roundTrip - worker.workerTotal) * 10) / 10;
    }
  });
  if (typeof flat.handlerMs === "number" && native.length)
    flat.handlerOutsideNativeMs =
      Math.round((flat.handlerMs - roundTrips) * 10) / 10;
  return Object.keys(flat).length ? flat : undefined;
}
function account(
  scenario: string,
  tool: string,
  iteration: number,
  warmup: boolean,
  wallMs: number,
  result: {
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
    _meta?: { timings?: unknown };
  },
): Sample {
  const content = (result.content ?? []) as Content[];
  const textBytes = content
    .filter((item) => item.type === "text")
    .reduce((sum, item) => sum + Buffer.byteLength(item.text ?? ""), 0);
  const structuredBytes =
    result.structuredContent === undefined
      ? 0
      : Buffer.byteLength(JSON.stringify(result.structuredContent));
  const images = content
    .filter((item) => item.type === "image" && item.data)
    .map((item) => inspectImage(item.mimeType ?? "", item.data ?? ""));
  const structured = result.structuredContent as
    | {
        ok?: boolean;
        data?: { elements?: unknown[]; truncated?: boolean };
        error?: { code?: string };
      }
    | undefined;
  let errorCode = structured?.error?.code;
  if (result.isError && !errorCode) {
    const text = content.find((item) => item.type === "text")?.text ?? "";
    errorCode = text.match(/"code":"([^"]+)"/)?.[1] ?? "error";
  }
  const sumTokens = (profile: keyof typeof imageProfiles) =>
    images.reduce(
      (sum, image) =>
        sum +
        (imageTokens(image, profile) ?? Math.ceil(image.bytes / bytesPerToken)),
      0,
    );
  const text = Math.ceil(textBytes / bytesPerToken);
  const contentView: Visible = {
    bytes: textBytes,
    images: images.length,
    tokens: text + sumTokens("highRes"),
  };
  const hasStructured =
    result.structuredContent !== undefined && result.structuredContent !== null;
  const wholeBytes = Buffer.byteLength(
    JSON.stringify({
      content: result.content ?? [],
      ...(hasStructured ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    }),
  );
  const visible: Record<ClientProfile, Visible> = {
    claudeCode: contentView,
    codex:
      hasStructured && !codexSingleForm
        ? {
            bytes: structuredBytes,
            images: 0,
            tokens: Math.ceil(structuredBytes / bytesPerToken),
          }
        : contentView,
    executor: {
      bytes: wholeBytes,
      images: 0,
      tokens: Math.ceil(wholeBytes / bytesPerToken),
    },
  };
  return {
    scenario,
    tool,
    iteration,
    warmup,
    ok: !result.isError,
    errorCode,
    errorText: result.isError
      ? content.find((item) => item.type === "text")?.text?.slice(0, 300)
      : undefined,
    wallMs: Math.round(wallMs * 100) / 100,
    textBytes,
    structuredBytes,
    images,
    tokens: {
      text,
      structured: Math.ceil(structuredBytes / bytesPerToken),
      imageLegacy: sumTokens("legacy"),
      imageHighRes: sumTokens("highRes"),
      content: text + sumTokens("highRes"),
    },
    visible,
    elements: Array.isArray(structured?.data?.elements)
      ? structured.data.elements.length
      : undefined,
    truncated: structured?.data?.truncated,
    timings: flattenTimings(result._meta?.timings),
  };
}

// ---------------------------------------------------------------- statistics and reports
function quantile(values: number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}
const round = (value: number) =>
  Number.isFinite(value) ? Math.round(value * 10) / 10 : value;
type ScenarioSummary = {
  scenario: string;
  tool: string;
  status: "measured" | "failed" | "blocked" | "skipped";
  reason?: string;
  n: number;
  failures: number;
  errorCodes: string[];
  firstMs?: number;
  wallMs?: {
    median: number;
    p90: number;
    min: number;
    max: number;
    mean: number;
  };
  textBytes?: number;
  structuredBytes?: number;
  imageBytes?: number;
  imagePixels?: string;
  imageFormat?: string;
  elements?: number;
  bytesPerElement?: number;
  tokens?: Sample["tokens"];
  visible?: Record<ClientProfile, Visible>;
  calls?: number;
  load?: { before: number; after: number };
  verification?: string;
  /** Text of the first measured reply when it is small (diagnosis across branches). */
  exampleReply?: string;
  /** Per-phase p50/p95 ms when the server ran with MACOS_COMPUTER_USE_TIMINGS=1. */
  timings?: Record<string, { p50: number; p95: number }>;
};
function summarize(
  scenario: string,
  tool: string,
  samples: Sample[],
  extra: Partial<ScenarioSummary> = {},
): ScenarioSummary {
  const measured = samples.filter((item) => !item.warmup);
  const ok = measured.filter((item) => item.ok);
  const failures = measured.length - ok.length;
  const first = samples.find((item) => item.warmup);
  const median = (pick: (sample: Sample) => number) =>
    quantile(ok.map(pick), 0.5);
  const image = ok.find((item) => item.images.length)?.images[0];
  const elements = ok.find((item) => item.elements !== undefined)?.elements;
  const textBytes = median((item) => item.textBytes);
  const summary: ScenarioSummary = {
    scenario,
    tool,
    status:
      measured.length === 0 ? "skipped" : failures ? "failed" : "measured",
    n: measured.length,
    failures,
    errorCodes: [...new Set(measured.flatMap((item) => item.errorCode ?? []))],
    firstMs: first?.wallMs,
    ...extra,
  };
  if (ok.length) {
    const wall = ok.map((item) => item.wallMs);
    summary.wallMs = {
      median: round(quantile(wall, 0.5)),
      p90: round(quantile(wall, 0.9)),
      min: round(Math.min(...wall)),
      max: round(Math.max(...wall)),
      mean: round(wall.reduce((a, b) => a + b, 0) / wall.length),
    };
    summary.textBytes = textBytes;
    summary.structuredBytes = median((item) => item.structuredBytes);
    summary.imageBytes = median((item) =>
      item.images.reduce((sum, value) => sum + value.bytes, 0),
    );
    if (image) {
      summary.imagePixels =
        image.width && image.height
          ? `${image.width}×${image.height}`
          : "unknown";
      summary.imageFormat = image.format;
    }
    if (elements) {
      summary.elements = elements;
      summary.bytesPerElement = Math.round(textBytes / elements);
    }
    summary.tokens = {
      text: median((item) => item.tokens.text),
      structured: median((item) => item.tokens.structured),
      imageLegacy: median((item) => item.tokens.imageLegacy),
      imageHighRes: median((item) => item.tokens.imageHighRes),
      content: median((item) => item.tokens.content),
    };
    if (ok.every((item) => item.visible))
      summary.visible = Object.fromEntries(
        clientProfiles.map((profile) => [
          profile,
          {
            bytes: median((item) => item.visible[profile].bytes),
            images: median((item) => item.visible[profile].images),
            tokens: median((item) => item.visible[profile].tokens),
          },
        ]),
      ) as Record<ClientProfile, Visible>;
    const timed = ok.filter((item) => item.timings);
    if (timed.length) {
      const keys = [
        ...new Set(timed.flatMap((item) => Object.keys(item.timings ?? {}))),
      ];
      summary.timings = Object.fromEntries(
        keys.map((key) => {
          const values = timed
            .map((item) => item.timings?.[key])
            .filter((value): value is number => typeof value === "number");
          return [
            key,
            {
              p50: round(quantile(values, 0.5)),
              p95: round(quantile(values, 0.95)),
            },
          ];
        }),
      );
    }
  }
  return summary;
}

type SchemaTool = {
  name: string;
  bytes: number;
  descriptionBytes: number;
  inputSchemaBytes: number;
  outputSchemaBytes: number;
  tokens: number;
};
type SchemaReport = {
  tools: number;
  totalBytes: number;
  totalTokens: number;
  pages: number;
  perTool: SchemaTool[];
};
function schemaReport(tools: Record<string, unknown>[], pages: number) {
  const perTool = tools
    .map((tool) => {
      const bytes = Buffer.byteLength(JSON.stringify(tool));
      return {
        name: String(tool.name),
        bytes,
        descriptionBytes: Buffer.byteLength(String(tool.description ?? "")),
        inputSchemaBytes: Buffer.byteLength(
          JSON.stringify(tool.inputSchema ?? {}),
        ),
        outputSchemaBytes: tool.outputSchema
          ? Buffer.byteLength(JSON.stringify(tool.outputSchema))
          : 0,
        tokens: Math.ceil(bytes / bytesPerToken),
      };
    })
    .sort((a, b) => b.bytes - a.bytes);
  const totalBytes = Buffer.byteLength(JSON.stringify({ tools }));
  return {
    tools: tools.length,
    totalBytes,
    totalTokens: Math.ceil(totalBytes / bytesPerToken),
    pages,
    perTool,
  } satisfies SchemaReport;
}

type Result = {
  kind: "macos-computer-use-bench";
  version: 1;
  label: string;
  outcome: "passed" | "failed" | "blocked";
  failure?: string;
  startedAt: string;
  finishedAt?: string;
  note: string;
  heuristics: Record<string, unknown>;
  environment: Record<string, unknown>;
  repeat: number;
  schema?: SchemaReport;
  scenarios: ScenarioSummary[];
  tasks: Record<string, unknown>[];
  findings: Record<string, unknown>[];
  samples: Sample[];
};

function formatMs(value?: number) {
  return value === undefined || !Number.isFinite(value) ? "–" : `${value}`;
}
function markdown(result: Result): string {
  const lines = [
    `# Benchmark: ${result.label}`,
    "",
    `- Outcome: **${result.outcome}**${result.failure ? ` (${result.failure.split("\n")[0]})` : ""}`,
    `- Started ${result.startedAt}; ${result.repeat} measured repetitions per scenario after one warm-up call (\`first\`).`,
    `- Checkout under test: \`${result.environment.checkout}\` at \`${result.environment.commit}\` (${result.environment.branch}${result.environment.dirty ? ", dirty" : ""}); worker build \`${result.environment.workerBuildId}\`; server runtime ${result.environment.runtime}${Object.keys((result.environment.serverEnv as object | undefined) ?? {}).length ? `; server env \`${JSON.stringify(result.environment.serverEnv)}\`` : ""}.`,
    `- ${result.note}`,
    "- Tokens are estimates: text at 4 bytes per token; images at width × height / 750 after the downscale Claude applies (high-res: 2576 px long edge, 3.75 MP; legacy: 1568 px, 1.15 MP). `content` tokens = text content + images (high-res); `structuredContent` is counted separately because clients differ in whether they forward it.",
    "",
    "## Calls",
    "",
    "| Scenario | Tool | Status | n | first ms | median ms | p90 ms | text B | structured B | image | elements (B/el) | est. tokens (content) | legacy img tok |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const item of result.scenarios) {
    const image = item.imagePixels
      ? `${item.imagePixels} ${item.imageFormat} ${Math.round((item.imageBytes ?? 0) / 1024)} KB`
      : "–";
    const elements = item.elements
      ? `${item.elements} (${item.bytesPerElement})`
      : "–";
    const status =
      item.status === "measured"
        ? "ok"
        : `${item.status}${item.reason ? `: ${item.reason}` : ""}${item.errorCodes.length ? ` (${item.errorCodes.join(", ")})` : ""}`;
    lines.push(
      `| ${item.scenario} | ${item.tool} | ${status} | ${item.n} | ${formatMs(item.firstMs)} | ${formatMs(item.wallMs?.median)} | ${formatMs(item.wallMs?.p90)} | ${item.textBytes ?? "–"} | ${item.structuredBytes ?? "–"} | ${image} | ${elements} | ${item.tokens?.content ?? "–"} | ${item.tokens?.imageLegacy || "–"} |`,
    );
  }
  if (result.scenarios.some((item) => item.visible)) {
    lines.push(
      "",
      "## Model-visible payload per client",
      "",
      `Bytes and estimated tokens the model receives from one reply. ${clientProfiles.map((profile) => clientLabels[profile]).join("; ")}. Tool schemas (\`tools/list\`) are sent by every client in its own format and are not repeated here.`,
      "",
      `| Scenario | ${clientProfiles.map((profile) => `${clientLabels[profile].split(" (")[0]} B / tok`).join(" | ")} | Image reaches the model |`,
      `| --- | ${clientProfiles.map(() => "---").join(" | ")} | --- |`,
    );
    for (const item of result.scenarios) {
      if (!item.visible || item.scenario.startsWith("schema")) continue;
      const visible = item.visible;
      const withImage = clientProfiles
        .filter((profile) => visible[profile].images > 0)
        .map((profile) => clientLabels[profile].split(" (")[0]);
      lines.push(
        `| ${item.scenario} | ${clientProfiles.map((profile) => `${visible[profile].bytes} / ${visible[profile].tokens}`).join(" | ")} | ${item.imagePixels ? withImage.join(", ") || "none (base64 only for Executor)" : "–"} |`,
      );
    }
  }
  if (result.scenarios.some((item) => item.timings)) {
    lines.push(
      "",
      "## Phase timings (server run with MACOS_COMPUTER_USE_TIMINGS=1)",
      "",
      "p50 / p95 ms per phase. Server layers: shapingMs, consentAndLabelsMs, progressMs (each wrapper's own time) and handlerMs. Per native request: roundTripMs, the worker's phases (worker.prepare, lease, validate, effectBefore, dispatch, settle, effectAfter, leaseRestore, workerTotal), outsideWorkerMs (transport, request handling, activity) and handlerOutsideNativeMs.",
      "",
      "| Scenario | Phases |",
      "| --- | --- |",
    );
    for (const item of result.scenarios) {
      if (!item.timings) continue;
      lines.push(
        `| ${item.scenario} | ${Object.entries(item.timings)
          .map(([key, value]) => `${key} ${value.p50}/${value.p95}`)
          .join("; ")} |`,
      );
    }
  }
  if (result.tasks.length) {
    lines.push(
      "",
      "## 10-step fixture task",
      "",
      "Same task both ways: click Increment, click Increment, set the text field, scroll the list, click Increment. Single tools need an observation before each of the 5 actions (10 calls); the `js` cell does it in one call (`cua` observes internally). Scored by fixture state.",
      "",
      "| Mode | MCP calls | median wall ms (sum of calls) | median end-to-end ms | text B | est. tokens (content) | Claude Code tok | Codex tok | Executor tok | passed |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const mode of ["single-tools", "js-cell"]) {
      const runs = result.tasks.filter(
        (task) => task.mode === mode && !task.warmup,
      ) as {
        calls: number;
        wallMs: number;
        endToEndMs: number;
        textBytes: number;
        tokens: number;
        visible?: Record<ClientProfile, number>;
        passed: boolean;
      }[];
      if (!runs.length) continue;
      const passed = runs.filter((task) => task.passed);
      const pick = (key: "wallMs" | "endToEndMs" | "textBytes" | "tokens") =>
        round(
          quantile(
            passed.map((task) => task[key]),
            0.5,
          ),
        );
      const client = (profile: ClientProfile) =>
        formatMs(
          round(
            quantile(
              passed.flatMap((task) =>
                task.visible ? [task.visible[profile]] : [],
              ),
              0.5,
            ),
          ),
        );
      lines.push(
        `| ${mode} | ${runs[0].calls} | ${formatMs(pick("wallMs"))} | ${formatMs(pick("endToEndMs"))} | ${formatMs(pick("textBytes"))} | ${formatMs(pick("tokens"))} | ${clientProfiles.map(client).join(" | ")} | ${passed.length}/${runs.length} |`,
      );
    }
  }
  if (result.findings.length) {
    lines.push("", "## Findings (not part of the outcome)", "");
    for (const finding of result.findings)
      lines.push(
        `- \`${finding.id}\`: ${finding.description}. Probes: \`${JSON.stringify(finding.probes)}\``,
      );
  }
  if (result.schema) {
    const schema = result.schema;
    lines.push(
      "",
      "## Tool schema footprint (`tools/list`)",
      "",
      `${schema.tools} tools, ${schema.totalBytes} bytes of JSON, ~${schema.totalTokens} tokens (4 bytes per token).`,
      "",
      "| Tool | bytes | description B | input schema B | output schema B | est. tokens |",
      "| --- | --- | --- | --- | --- | --- |",
      ...schema.perTool.map(
        (tool) =>
          `| ${tool.name} | ${tool.bytes} | ${tool.descriptionBytes} | ${tool.inputSchemaBytes} | ${tool.outputSchemaBytes} | ${tool.tokens} |`,
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- compare mode
if (argv[0] === "--compare") {
  const [a, b] = await Promise.all(
    argv.slice(1, 3).map(async (path) => {
      if (!path) throw new Error("usage: --compare <a.json> <b.json>");
      return JSON.parse(await readFile(path, "utf8")) as Result;
    }),
  );
  const pct = (from?: number, to?: number) =>
    from && to !== undefined
      ? `${Math.round(((to - from) / from) * 100)}%`
      : "–";
  const lines = [
    `# Benchmark comparison: ${a.label} → ${b.label}`,
    "",
    `A: ${a.environment.commit} (${a.startedAt}); B: ${b.environment.commit} (${b.startedAt}). Both on a shared machine; treat differences under ~15 % in wall time as noise.`,
    "",
    "| Scenario | median ms A | median ms B | Δ | text B A | text B B | Δ | tokens A | tokens B | Δ |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const left of a.scenarios) {
    const right = b.scenarios.find((item) => item.scenario === left.scenario);
    if (!right) {
      lines.push(
        `| ${left.scenario} | ${formatMs(left.wallMs?.median)} | missing in B | | | | | | | |`,
      );
      continue;
    }
    lines.push(
      `| ${left.scenario} | ${formatMs(left.wallMs?.median)} | ${formatMs(right.wallMs?.median)} | ${pct(left.wallMs?.median, right.wallMs?.median)} | ${left.textBytes ?? "–"} | ${right.textBytes ?? "–"} | ${pct(left.textBytes, right.textBytes)} | ${left.tokens?.content ?? "–"} | ${right.tokens?.content ?? "–"} | ${pct(left.tokens?.content, right.tokens?.content)} |`,
    );
  }
  for (const right of b.scenarios)
    if (!a.scenarios.some((item) => item.scenario === right.scenario))
      lines.push(
        `| ${right.scenario} | missing in A | ${formatMs(right.wallMs?.median)} | | | | | | | |`,
      );
  const both = a.scenarios.filter((left) =>
    b.scenarios.some(
      (right) =>
        right.scenario === left.scenario && right.visible && left.visible,
    ),
  );
  if (both.length) {
    lines.push(
      "",
      "Model-visible tokens per client (A → B):",
      "",
      `| Scenario | ${clientProfiles.map((profile) => clientLabels[profile].split(" (")[0]).join(" | ")} |`,
      `| --- | ${clientProfiles.map(() => "---").join(" | ")} |`,
    );
    for (const left of both) {
      const right = b.scenarios.find((item) => item.scenario === left.scenario);
      lines.push(
        `| ${left.scenario} | ${clientProfiles.map((profile) => `${left.visible?.[profile].tokens} → ${right?.visible?.[profile].tokens} (${pct(left.visible?.[profile].tokens, right?.visible?.[profile].tokens)})`).join(" | ")} |`,
      );
    }
  }
  if (a.schema && b.schema)
    lines.push(
      "",
      `Schema: ${a.schema.tools} tools / ${a.schema.totalBytes} B → ${b.schema.tools} tools / ${b.schema.totalBytes} B (${pct(a.schema.totalBytes, b.schema.totalBytes)}).`,
    );
  const out = resolve(
    root,
    `artifacts/bench-compare-${new Date().toISOString().replace(/[:.]/g, "-")}.md`,
  );
  await mkdir(resolve(root, "artifacts"), { recursive: true });
  await Bun.write(out, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  console.log(JSON.stringify({ artifact: out }));
  process.exit(0);
}

// ---------------------------------------------------------------- performance gate
const gateBaseline = flag("gate");
const gateBudgets = {
  ...defaultBudgets,
  noise: Number(flag("gate-noise") ?? defaultBudgets.noise),
};
/** Gates `candidate` against the --gate baseline, writes gate.md/gate.json, returns the breaches. */
async function runGate(
  candidate: BenchResult,
  outDir: string,
): Promise<number> {
  const baseline = JSON.parse(
    await readFile(gateBaseline as string, "utf8"),
  ) as BenchResult;
  const verdict = gate(baseline, candidate, gateBudgets);
  await Bun.write(resolve(outDir, "gate.md"), verdict.markdown);
  await Bun.write(
    resolve(outDir, "gate.json"),
    JSON.stringify(
      {
        baseline: gateBaseline,
        budgets: gateBudgets,
        failed: verdict.failed,
        rows: verdict.rows,
      },
      null,
      2,
    ),
  );
  console.log(verdict.markdown);
  return verdict.failed;
}
// --gate <baseline> --candidate <result>: gate a recorded run without measuring.
if (gateBaseline && flag("candidate")) {
  const candidatePath = resolve(flag("candidate") as string);
  const candidate = JSON.parse(
    await readFile(candidatePath, "utf8"),
  ) as BenchResult;
  const failed = await runGate(candidate, resolve(candidatePath, ".."));
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------- setup
const repeat = Number(flag("repeat") ?? 5);
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100)
  throw new Error("--repeat must be an integer from 1 to 100");
const checkout = resolve(flag("checkout") ?? root);
const serverPath = resolve(
  flag("server") ?? resolve(checkout, "dist/server.js"),
);
const runtime = flag("runtime") ?? "node";
const only = flag("only")
  ?.split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const selected = (id: string) =>
  !only || only.some((item) => id === item || id.startsWith(`${item}.`));
const schemaOnly = only?.length === 1 && only[0] === "schema";
function git(args: string[]): string {
  try {
    return execFileSync("git", ["-C", checkout, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}
const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
const label = (flag("label") ?? branch ?? basename(checkout)).replace(
  /[^\w.-]+/g,
  "-",
);
const startedAt = new Date().toISOString();
const directory = resolve(
  flag("out") ??
    resolve(
      root,
      `artifacts/bench-${label}-${startedAt.replace(/[:.]/g, "-")}`,
    ),
);
await mkdir(directory, { recursive: true });

const { bundleBuildId, queryWorker } = await import("../src/native.js");
const socket = socketPath();
const appPath = schemaOnly
  ? resolve(checkout, "build/macOS Computer Use Worker.app")
  : await stageTestWorker(checkout);
// Server configuration under test: --env KEY=VALUE, repeatable, recorded in the artifact.
const serverEnv = Object.fromEntries(
  argv.flatMap((item, index) => {
    const value =
      item === "--env"
        ? argv[index + 1]
        : item.startsWith("--env=")
          ? item.slice(6)
          : undefined;
    if (value === undefined) return [];
    const at = value.indexOf("=");
    if (at <= 0) throw new Error(`--env expects KEY=VALUE, got ${value}`);
    return [[value.slice(0, at), value.slice(at + 1)]];
  }),
);
const env = {
  ...process.env,
  ...serverEnv,
  MACOS_COMPUTER_USE_APP_PATH: appPath,
  MACOS_COMPUTER_USE_SOCKET_PATH: socket,
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
} as Record<string, string>;
const result: Result = {
  kind: "macos-computer-use-bench",
  version: 1,
  label,
  outcome: "failed",
  startedAt,
  note: "Timings were taken on a shared development Mac while other sessions were building and testing; compare medians, not single calls, and repeat before trusting differences under ~15 %.",
  heuristics: {
    textBytesPerToken: bytesPerToken,
    imageTokens: "ceil(w*h/750) after downscale, capped",
    imageProfiles,
  },
  environment: {
    checkout,
    commit: git(["rev-parse", "HEAD"]),
    branch,
    dirty: git(["status", "--porcelain"]) !== "",
    // A checkout synced into a VM has no usable .git (a worktree's .git names a host path).
    benchCommit: (() => {
      try {
        return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return "unknown";
      }
    })(),
    server: serverPath,
    runtime: `${runtime} ${execFileSync(runtime === "bun" ? process.execPath : "node", ["--version"], { encoding: "utf8" }).trim()}`,
    worker: appPath,
    workerBuildId: (await bundleBuildId(appPath)) ?? "none",
    macOS: execFileSync("sw_vers", ["-productVersion"], {
      encoding: "utf8",
    }).trim(),
    hardware: execFileSync("sysctl", ["-n", "hw.model"], {
      encoding: "utf8",
    }).trim(),
    cpus: navigator.hardwareConcurrency,
    workerMode: "daemon (private socket)",
    serverEnv,
  },
  repeat,
  scenarios: [],
  tasks: [],
  findings: [],
  samples: [],
};

const client = new Client({
  name: "macos-computer-use-bench",
  version: "0.1.0",
});
const transport = new StdioClientTransport({
  command: runtime === "bun" ? process.execPath : "node",
  args: [serverPath],
  stderr: "pipe",
  env,
});
let fixture: RunningFixture | undefined;
let userFront: FrontmostApp | undefined;
let available = new Set<string>();

async function call(
  scenario: string,
  tool: string,
  args: Record<string, unknown>,
  iteration: number,
  warmup: boolean,
): Promise<{ sample: Sample; result: Record<string, unknown> }> {
  const started = performance.now();
  const reply = (await client.callTool(
    { name: tool, arguments: args },
    { timeout: 120000 },
  )) as Record<string, unknown>;
  const sample = account(
    scenario,
    tool,
    iteration,
    warmup,
    performance.now() - started,
    reply,
  );
  result.samples.push(sample);
  return { sample, result: reply };
}
const data = (reply: Record<string, unknown>) =>
  ((reply.structuredContent as { data?: Record<string, unknown> } | undefined)
    ?.data ?? {}) as Record<string, unknown>;
type Element = {
  elementId: string;
  role: string;
  title?: string;
  value?: string;
  description?: string;
  bounds?: { x: number; y: number; width: number; height: number };
};
async function observe(): Promise<{
  observationId: string;
  elements: Element[];
  windows: { windowId: number }[];
}> {
  const reply = await client.callTool({
    name: "macos_observe",
    arguments: { app: String(fixture?.pid) },
  });
  if (reply.isError)
    throw new Error(`observe failed: ${JSON.stringify(reply.content)}`);
  return data(reply as Record<string, unknown>) as never;
}
function find(elements: Element[], predicate: (item: Element) => boolean) {
  const found = elements.find(predicate);
  if (!found) throw new Error("fixture element missing from observation");
  return found;
}
const isIncrement = (item: Element) =>
  item.role === "AXButton" && item.title === "Increment";
const isField = (item: Element) => item.role === "AXTextField";
const isList = (item: Element) =>
  item.role === "AXScrollArea" && item.description !== "Fixture rich text area";

/**
 * Runs one scenario: a warm-up iteration, then `repeat` measured ones. `prepare` runs untimed
 * before each iteration and returns the arguments; `verify` runs untimed after it and throws
 * when the fixture does not show the effect.
 */
async function scenario(
  id: string,
  tool: string,
  options: {
    needs?: "accessibility" | "screen";
    prepare?: (iteration: number) => Promise<Record<string, unknown>>;
    args?: Record<string, unknown>;
    verify?: (
      iteration: number,
      reply: Record<string, unknown>,
    ) => Promise<void>;
    verification?: string;
  },
) {
  if (!selected(id)) return;
  if (!available.has(tool)) {
    result.scenarios.push({
      ...summarize(id, tool, []),
      status: "skipped",
      reason: `${tool} not in tools/list of the checkout under test`,
    });
    return;
  }
  if (options.needs && !permissions[options.needs]) {
    result.scenarios.push({
      ...summarize(id, tool, []),
      status: "blocked",
      reason: `${options.needs === "screen" ? "Screen Recording" : "Accessibility"} permission missing for the worker`,
    });
    return;
  }
  const before = loadavg()[0];
  const samples: Sample[] = [];
  let verifyFailure: string | undefined;
  let exampleReply: string | undefined;
  for (let iteration = 0; iteration <= repeat; iteration++) {
    const args = options.prepare
      ? await options.prepare(iteration)
      : (options.args ?? {});
    const { sample, result: reply } = await call(
      id,
      tool,
      args,
      iteration,
      iteration === 0,
    );
    samples.push(sample);
    if (iteration === 1 && sample.textBytes < 2000)
      exampleReply = (reply.content as Content[])
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
    if (sample.ok && options.verify)
      await options.verify(iteration, reply).catch((error) => {
        sample.ok = false;
        sample.errorCode = "effect_not_observed";
        verifyFailure = String(error instanceof Error ? error.message : error);
      });
  }
  const summary = summarize(id, tool, samples, {
    load: { before: round(before), after: round(loadavg()[0]) },
    verification: options.verification,
    exampleReply,
  });
  if (verifyFailure) summary.reason = verifyFailure;
  result.scenarios.push(summary);
  console.log(
    `${id}: ${summary.status} median ${summary.wallMs?.median ?? "–"} ms, text ${summary.textBytes ?? "–"} B, tokens ${summary.tokens?.content ?? "–"}`,
  );
}

/**
 * The server as a client's own configuration starts it: the SDK's safe environment plus this
 * run's --env values, without the E2E harness's suite settings (e2e/test-worker.ts selects
 * MACOS_COMPUTER_USE_TOOL_PROFILE=full so suites reach every tool). tools/list needs no worker.
 */
async function probeCatalog(name: string) {
  const probe = new Client({ name, version: "1" });
  await probe.connect(
    new StdioClientTransport({
      command: runtime === "bun" ? process.execPath : "node",
      args: [serverPath],
      stderr: "pipe",
      env: { ...getDefaultEnvironment(), ...serverEnv },
    }),
  );
  const tools: Record<string, unknown>[] = [];
  let pages = 0;
  let cursor: string | undefined;
  do {
    const page = await probe.listTools(cursor ? { cursor } : undefined);
    pages++;
    tools.push(...(page.tools as unknown as Record<string, unknown>[]));
    cursor = page.nextCursor;
  } while (cursor && pages < 100);
  return { probe, tools, pages };
}

let permissions: { accessibility?: boolean; screen?: boolean } = {};
try {
  await client.connect(transport);
  // tools/list: footprint once (all pages), then timed repetitions of the first page.
  const tools: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  let pages = 0;
  const seen = new Set<string>();
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    pages++;
    tools.push(...(page.tools as unknown as Record<string, unknown>[]));
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor))
      throw new Error("tools/list cursor repeated");
    if (cursor) seen.add(cursor);
  } while (cursor);
  // Scenarios run against the catalog this bench's server publishes (the harness selects the
  // full profile); the footprint is the default catalog a client's own configuration gets.
  available = new Set(tools.map((tool) => String(tool.name)));
  const defaults = await probeCatalog("macos-computer-use-bench");
  result.schema = schemaReport(defaults.tools, defaults.pages);
  const codex = await probeCatalog("codex-mcp-client");
  codexSingleForm = codex.tools.every(
    (tool) => tool.outputSchema === undefined,
  );
  await codex.probe.close();
  (result.environment as Record<string, unknown>).codexShape = codexSingleForm
    ? "content only (no output schemas for codex-mcp-client)"
    : "structuredContent when present";
  (result.environment as Record<string, unknown>).catalogUnderTest = {
    tools: tools.length,
    bytes: Buffer.byteLength(JSON.stringify(tools)),
  };
  if (selected("schema")) {
    const samples: Sample[] = [];
    for (let iteration = 0; iteration <= repeat; iteration++) {
      const started = performance.now();
      const page = await defaults.probe.listTools();
      const wallMs = performance.now() - started;
      samples.push({
        ...account("schema", "tools/list", iteration, iteration === 0, wallMs, {
          content: [{ type: "text", text: JSON.stringify(page) }],
        }),
      });
    }
    result.samples.push(...samples);
    result.scenarios.push(
      summarize("schema.tools_list", "tools/list", samples),
    );
  }
  await defaults.probe.close();
  if (!schemaOnly) {
    userFront = frontmostApp();
    // permissions first: its warm-up call launches the worker (cold start).
    {
      const before = loadavg()[0];
      const samples: Sample[] = [];
      for (let iteration = 0; iteration <= repeat; iteration++) {
        const { sample, result: reply } = await call(
          "permissions",
          "macos_permissions",
          {},
          iteration,
          iteration === 0,
        );
        samples.push(sample);
        const value = data(reply);
        permissions = {
          accessibility: value.accessibility === true,
          screen: value.screenRecording === true,
        };
        result.environment.permissions = {
          accessibility: value.accessibility,
          screenRecording: value.screenRecording,
          screenRecordingUsable: value.screenRecordingUsable,
        };
      }
      if (selected("permissions"))
        result.scenarios.push(
          summarize("permissions", "macos_permissions", samples, {
            load: { before: round(before), after: round(loadavg()[0]) },
          }),
        );
    }
    await scenario("list_apps", "macos_list_apps", { args: {} });

    fixture = await startFixture(await buildFixture(root), directory);
    const app = String(fixture.pid);
    if (permissions.accessibility) {
      // The fixture writes its state before macOS publishes its tree; wait for the real control.
      const deadline = Date.now() + 15000;
      // What the last read showed, for the error when the control never appears.
      let last = "no observation";
      for (;;) {
        const state = await observe().catch((error: Error) => {
          last = error.message.slice(0, 600);
          return undefined;
        });
        if (state?.elements.some(isIncrement)) break;
        if (state)
          last = JSON.stringify({
            elements: state.elements.length,
            windows: state.windows.length,
            truncated: (state as { truncated?: boolean }).truncated,
            first: state.elements
              .slice(0, 12)
              .map((item) => `${item.role}:${item.title ?? ""}`),
          });
        if (Date.now() > deadline)
          throw new Error(
            `fixture Accessibility controls never appeared; last observe: ${last}`,
          );
        await Bun.sleep(150);
      }
    }
    await scenario("observe.default", "macos_observe", {
      needs: "accessibility",
      args: { app },
    });
    for (const limit of [50, 10])
      await scenario(`observe.limit${limit}`, "macos_observe", {
        needs: "accessibility",
        args: { app, limit },
      });
    await scenario("observe.screenshot", "macos_observe", {
      needs: "screen",
      args: { app, includeScreenshot: true },
    });
    await scenario("screenshot", "macos_screenshot", {
      needs: "screen",
      args: { app },
      verify: async (iteration, reply) => {
        if (iteration !== 1) return;
        const image = (reply.content as Content[]).find(
          (item) => item.type === "image",
        );
        if (image?.data)
          await Bun.write(
            resolve(directory, "screenshot.png"),
            Buffer.from(image.data, "base64"),
          );
      },
    });
    await scenario("read_text", "macos_read_text", {
      needs: "screen",
      args: { app },
      verify: async (_iteration, reply) => {
        if (!JSON.stringify(data(reply)).includes("Increment"))
          throw new Error("OCR did not return the Increment label");
      },
      verification: "OCR output contains the Increment label",
    });

    // Actions: each is preceded by an untimed observation and followed by a fixture check.
    let clicks = 0;
    await scenario("click", "macos_click", {
      needs: "accessibility",
      prepare: async () => {
        clicks = Number((await fixture?.state())?.clicks ?? 0);
        const state = await observe();
        return {
          observationId: state.observationId,
          elementId: find(state.elements, isIncrement).elementId,
        };
      },
      verify: async () => {
        if (!(await fixture?.until((s) => Number(s.clicks) === clicks + 1)))
          throw new Error("click count did not increase");
      },
      verification: "fixture click count +1",
    });
    await scenario("set_value", "macos_set_value", {
      needs: "accessibility",
      prepare: async (iteration) => {
        const state = await observe();
        return {
          observationId: state.observationId,
          elementId: find(state.elements, isField).elementId,
          text: `bench value ${iteration}`,
        };
      },
      verify: async (iteration) => {
        if (
          !(await fixture?.until((s) => s.text === `bench value ${iteration}`))
        )
          throw new Error("text field value not set");
      },
      verification: "fixture text equals the value",
    });
    let typedBefore = "";
    if (
      selected("type") &&
      available.has("macos_type_text") &&
      permissions.accessibility
    ) {
      // Focus the field and select its text once, untimed, as a user would before typing.
      let state = await observe();
      const field = find(state.elements, isField);
      if (!field.bounds) throw new Error("text field has no bounds");
      await client.callTool({
        name: "macos_click",
        arguments: {
          observationId: state.observationId,
          delivery: "background",
          x: field.bounds.x + 80,
          y: field.bounds.y + field.bounds.height / 2,
        },
      });
      state = await observe();
      await client.callTool({
        name: "macos_press_key",
        arguments: {
          observationId: state.observationId,
          delivery: "background",
          key: "cmd+a",
        },
      });
    }
    await scenario("type", "macos_type_text", {
      needs: "accessibility",
      prepare: async () => {
        typedBefore = String((await fixture?.state())?.text ?? "");
        const state = await observe();
        return {
          observationId: state.observationId,
          delivery: "background",
          text: "bench",
        };
      },
      verify: async (iteration) => {
        const expected = iteration === 0 ? "bench" : `${typedBefore}bench`;
        if (!(await fixture?.until((s) => s.text === expected)))
          throw new Error(
            `typed text not observed (expected ${JSON.stringify(expected)}, got ${JSON.stringify((await fixture?.state())?.text)})`,
          );
      },
      verification: "fixture text gains the typed characters",
    });
    await scenario("press_key", "macos_press_key", {
      needs: "accessibility",
      prepare: async () => {
        const state = await observe();
        return {
          observationId: state.observationId,
          delivery: "background",
          key: "cmd+a",
        };
      },
      verify: async () => {
        const state = await fixture?.state();
        if (Number(state?.attemptedBeeps) > 0)
          throw new Error("key press made the fixture beep");
      },
      verification: "Select All handled without an alert beep",
    });
    let scrollBefore = 0;
    let scrollDown = true;
    await scenario("scroll", "macos_scroll", {
      needs: "accessibility",
      prepare: async () => {
        scrollBefore = Number((await fixture?.state())?.scrollY ?? 0);
        scrollDown = scrollBefore < 600;
        const state = await observe();
        return {
          observationId: state.observationId,
          delivery: "background",
          elementId: find(state.elements, isList).elementId,
          direction: scrollDown ? "down" : "up",
          amount: 300,
        };
      },
      verify: async () => {
        const moved = await fixture?.until((s) =>
          scrollDown
            ? Number(s.scrollY) > scrollBefore
            : Number(s.scrollY) < scrollBefore,
        );
        if (!moved)
          throw new Error(
            `scroll ${scrollDown ? "down" : "up"} did not move that way: scrollY ${scrollBefore} → ${(await fixture?.state())?.scrollY}`,
          );
      },
      verification: "fixture scrollY moves in the requested direction",
    });
    const condition = {
      kind: "element",
      state: "appears",
      match: { role: "AXButton", title: "Increment" },
    };
    await scenario("wait.satisfied", "macos_wait", {
      needs: "accessibility",
      args: { app, conditions: [condition], timeoutMs: 5000 },
    });
    await scenario("wait.satisfied_no_observe", "macos_wait", {
      needs: "accessibility",
      args: { app, conditions: [condition], timeoutMs: 5000, observe: false },
    });
    // Act, then wait for the effect: valueChanged against the value read before the click.
    const statusValue = (state: Awaited<ReturnType<typeof observe>>) =>
      String(
        state.elements.find(
          (item) =>
            item.role === "AXStaticText" &&
            String(item.value ?? "").startsWith("Clicks:"),
        )?.value ?? "",
      );
    await scenario("wait.after_click", "macos_wait", {
      needs: "accessibility",
      prepare: async () => {
        const state = await observe();
        const before = statusValue(state);
        await client.callTool({
          name: "macos_click",
          arguments: {
            observationId: state.observationId,
            elementId: find(state.elements, isIncrement).elementId,
          },
        });
        return {
          app,
          timeoutMs: 5000,
          observe: false,
          conditions: [
            {
              kind: "element",
              state: "valueChanged",
              match: { role: "AXStaticText", value: "Clicks:" },
              fromValue: before,
            },
          ],
        };
      },
      verification: "click (untimed) then valueChanged with fromValue",
    });
    // Finding, outside the outcome: a click sent by the same client while a wait is pending.
    if (selected("wait") && permissions.accessibility) {
      const probes: Record<string, unknown>[] = [];
      for (let iteration = 0; iteration < 2; iteration++) {
        const state = await observe();
        const started = performance.now();
        let clickReplyMs: number | undefined;
        setTimeout(() => {
          void client
            .callTool({
              name: "macos_click",
              arguments: {
                observationId: state.observationId,
                elementId: find(state.elements, isIncrement).elementId,
              },
            })
            .then(() => {
              clickReplyMs = Math.round(performance.now() - started);
            });
        }, 200);
        const reply = await client.callTool({
          name: "macos_wait",
          arguments: {
            app,
            timeoutMs: 3000,
            observe: false,
            conditions: [
              {
                kind: "element",
                state: "valueChanged",
                match: { role: "AXStaticText", value: "Clicks:" },
              },
            ],
          },
        });
        const waitMs = Math.round(performance.now() - started);
        await fixture?.until(() => clickReplyMs !== undefined, 10000);
        probes.push({
          clickSentMs: 200,
          clickReplyMs,
          waitMs,
          waitOk: !reply.isError,
        });
      }
      result.findings.push({
        id: "wait.concurrent_click",
        description:
          "macos_wait (valueChanged, 3 s timeout) with a macos_click sent 200 ms later by the same MCP client",
        probes,
      });
    }

    // js: initialization (one entry point per fresh runtime), a no-op cell, then the task.
    const init = `var app = await cua.getApp(${JSON.stringify(app)});`;
    await scenario("js.init", "js", {
      needs: "accessibility",
      prepare: async () => {
        await client.callTool({ name: "js_reset", arguments: {} });
        return { code: init };
      },
      verification:
        "js_reset (untimed) then cua.getApp; includes API docs and initial state",
    });
    await scenario("js.noop", "js", {
      args: { code: 'nodeRepl.write("ok");' },
    });

    // 10-step task. Single tools: 5 × (observe + action). js: one cell, same 5 actions.
    async function taskCheck(
      before: Awaited<ReturnType<RunningFixture["state"]>>,
      text: string,
      down: boolean,
    ) {
      return Boolean(
        await fixture?.until(
          (s) =>
            Number(s.clicks) === Number(before.clicks) + 3 &&
            s.text === text &&
            (down
              ? Number(s.scrollY) > Number(before.scrollY)
              : Number(s.scrollY) < Number(before.scrollY)),
        ),
      );
    }
    if (selected("task") && permissions.accessibility) {
      for (const mode of ["single-tools", "js-cell"] as const) {
        if (
          !selected(`task.${mode}`) &&
          only?.some((item) => item.startsWith("task."))
        )
          continue;
        if (mode === "js-cell") {
          await client.callTool({ name: "js_reset", arguments: {} });
          await client.callTool({ name: "js", arguments: { code: init } });
        }
        for (let iteration = 0; iteration <= repeat; iteration++) {
          const before = (await fixture?.state()) ?? {};
          const down = Number(before.scrollY ?? 0) < 600;
          const text = `task ${mode} ${iteration}`;
          const id = `task.${mode}`;
          const callSamples: Sample[] = [];
          const started = performance.now();
          if (mode === "single-tools") {
            const steps: [
              string,
              (
                s: Awaited<ReturnType<typeof observe>>,
              ) => Record<string, unknown>,
            ][] = [
              [
                "macos_click",
                (s) => ({ elementId: find(s.elements, isIncrement).elementId }),
              ],
              [
                "macos_click",
                (s) => ({ elementId: find(s.elements, isIncrement).elementId }),
              ],
              [
                "macos_set_value",
                (s) => ({
                  elementId: find(s.elements, isField).elementId,
                  text,
                }),
              ],
              [
                "macos_scroll",
                (s) => ({
                  elementId: find(s.elements, isList).elementId,
                  direction: down ? "down" : "up",
                  amount: 300,
                }),
              ],
              [
                "macos_click",
                (s) => ({ elementId: find(s.elements, isIncrement).elementId }),
              ],
            ];
            for (const [tool, args] of steps) {
              const observed = await call(
                id,
                "macos_observe",
                { app },
                iteration,
                iteration === 0,
              );
              callSamples.push(observed.sample);
              const state = data(observed.result) as Awaited<
                ReturnType<typeof observe>
              >;
              const acted = await call(
                id,
                tool,
                { observationId: state.observationId, ...args(state) },
                iteration,
                iteration === 0,
              );
              callSamples.push(acted.sample);
            }
          } else {
            // An async IIFE: cells share one persistent context, so top-level const would be
            // redeclared on the next repetition.
            const code = String.raw`await (async () => {
const lines = (await app.getAXState({ emit: false, disableDiffing: true })).split("\n");
const index = (test) => { const line = lines.find(test); if (!line) throw new Error("fixture element missing"); return Number(line.match(/\[(\d+)\]/)[1]); };
const increment = index((l) => /\] AXButton "Increment"/.test(l));
const field = index((l) => /\] AXTextField/.test(l));
const list = index((l) => /\] AXScrollArea/.test(l) && !l.includes("Fixture rich text area"));
await app.click(increment);
await app.click(increment);
await app.setValue(field, ${JSON.stringify(text)});
await app.scroll(list, ${JSON.stringify(down ? "down" : "up")}, 1);
await app.click(increment);
nodeRepl.write("done");
})();`;
            const cell = await call(
              id,
              "js",
              { code },
              iteration,
              iteration === 0,
            );
            callSamples.push(cell.sample);
          }
          const endToEndMs = performance.now() - started;
          const passed =
            callSamples.every((item) => item.ok) &&
            (await taskCheck(before, text, down));
          result.tasks.push({
            mode,
            iteration,
            warmup: iteration === 0,
            calls: callSamples.length,
            wallMs: round(
              callSamples.reduce((sum, item) => sum + item.wallMs, 0),
            ),
            endToEndMs: round(endToEndMs),
            textBytes: callSamples.reduce(
              (sum, item) => sum + item.textBytes,
              0,
            ),
            structuredBytes: callSamples.reduce(
              (sum, item) => sum + item.structuredBytes,
              0,
            ),
            tokens: callSamples.reduce(
              (sum, item) => sum + item.tokens.content,
              0,
            ),
            visible: Object.fromEntries(
              clientProfiles.map((profile) => [
                profile,
                callSamples.reduce(
                  (sum, item) => sum + item.visible[profile].tokens,
                  0,
                ),
              ]),
            ),
            passed,
            errors: callSamples.flatMap((item) => item.errorCode ?? []),
          });
        }
        const runs = result.tasks.filter(
          (task) => task.mode === mode && !task.warmup,
        );
        console.log(
          `task.${mode}: ${runs.filter((task) => task.passed).length}/${runs.length} passed`,
        );
      }
    } else if (selected("task"))
      for (const mode of ["single-tools", "js-cell"])
        result.scenarios.push({
          ...summarize(
            `task.${mode}`,
            mode === "js-cell" ? "js" : "macos_*",
            [],
          ),
          status: "blocked",
          reason: "Accessibility permission missing for the worker",
        });
    if (userFront)
      result.environment.userFocus = assertUserFocusKept(userFront, "bench");
  }
  const failedTasks = result.tasks.filter(
    (task) => !task.warmup && !task.passed,
  );
  const failedScenarios = result.scenarios.filter(
    (item) => item.status === "failed",
  );
  const blocked = result.scenarios.filter((item) => item.status === "blocked");
  result.outcome =
    failedTasks.length || failedScenarios.length
      ? "failed"
      : blocked.length
        ? "blocked"
        : "passed";
  if (result.outcome === "failed")
    result.failure = `failed scenarios: ${failedScenarios.map((item) => item.scenario).join(", ") || "none"}; failed task runs: ${failedTasks.length}`;
  if (result.outcome === "blocked")
    result.failure = `blocked scenarios: ${blocked.map((item) => `${item.scenario} (${item.reason})`).join(", ")}`;
} catch (error) {
  result.failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(result.failure);
} finally {
  fixture?.app.kill();
  if (fixture) await fixture.app.exited;
  if (!schemaOnly) {
    // Never stop a worker while a Screen Recording confirmation it raised may be on screen.
    const consent = await waitForConsentSettled(() =>
      queryWorker("permissions", socket),
    );
    result.environment.consentWait = consent;
  }
  await client.close().catch(() => {});
  if (!schemaOnly) {
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
    await removeStoppedSocket(socket, () => queryWorker("permissions", socket));
  }
  result.finishedAt = new Date().toISOString();
  await Bun.write(
    resolve(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  await Bun.write(resolve(directory, "summary.md"), markdown(result));
  console.log(JSON.stringify({ outcome: result.outcome, artifact: directory }));
  process.exitCode =
    result.outcome === "passed" ? 0 : result.outcome === "blocked" ? 2 : 1;
  // A gate breach fails the run even when every scenario passed.
  if (
    gateBaseline &&
    (await runGate(result as unknown as BenchResult, directory))
  )
    process.exitCode = 1;
}
