import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
// Tool-schema budget (docs/features/perception-budget.md). Measures the signed Rust production catalog.
// Explicit MACOS_COMPUTER_USE_E2E_RUNTIME=legacy-baseline measures the source server once
// per profile (server.ts connects stdio when it loads, so each profile needs its own process),
// lists its tools, and fails when a profile or a single tool exceeds its cap, or when a profile
// publishes other tools than it declares. tools/list needs no native worker and none is started,
// so this runs in `bun run check` without permissions or the shared E2E lock.
//
//   bun scripts/check-tool-budget.ts            # check (part of bun run check)
//   bun scripts/check-tool-budget.ts --report   # also list every tool of every profile
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import { toolProfiles } from "../e2e/fixtures/public-tool-profiles.js";
import { publicReleaseCatalog } from "../e2e/public-release-catalog.js";
import { productExecutable, productRuntime } from "./product-entrypoints.js";

const root = resolve(import.meta.dir, "..");
/**
 * Caps in bytes (~4 bytes per token) on what a client loads up front: the whole tools/list JSON
 * plus the server instructions. The default (core) publishes slim definitions and stays under
 * 10 KB / ~2.5k tokens; full and js-only are parked and capped so growth there is a decision,
 * not an accident.
 */
const profileCaps: Record<string, number> = {
  default: 10_000,
  core: 10_000,
  full: 95_000,
  "js-only": 3_200,
};
/** Per tool, in the same bytes. Tools that legitimately carry a union get a named cap. */
const toolCap = 4_000;
const toolCaps: Record<string, number> = {
  macos_batch: 7_000,
  macos_teach: 6_500,
  macos_wait: 5_000,
};

type Measured = {
  profile: string;
  names: string[];
  tools: { name: string; wire: number; model: number }[];
  wire: number;
  model: number;
  instructions: number;
};
async function measure(profile?: string): Promise<Measured> {
  // Only the SDK's safe defaults (HOME, PATH, …): shell MACOS_COMPUTER_USE_* settings must not
  // change what is measured.
  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
    ...(profile ? { MACOS_COMPUTER_USE_TOOL_PROFILE: profile } : {}),
  };
  const transport = new StdioClientTransport({
    command: process.env.MACOS_COMPUTER_USE_NODE_PATH ?? "node",
    args: [resolve(root, "build/legacy/dist/server.js")],
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: "tool-budget", version: "1" });
  try {
    let tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
    let instructions = "";
    if (productRuntime() === "rust") {
      const binary = productExecutable(root, "mcu-server");
      const catalog = JSON.parse(
        execFileSync(binary, ["--catalog", "--client", "tool-budget"], {
          env: { ...env, MACOS_COMPUTER_USE_MIGRATION_PROBE: "0" },
          encoding: "utf8",
          maxBuffer: 1_000_000,
        }),
      );
      if (!Array.isArray(catalog.tools))
        throw new Error("Rust production catalog did not return tools");
      tools = catalog.tools;
      if (typeof catalog.instructions !== "string")
        throw new Error("Rust production catalog did not return instructions");
      instructions = catalog.instructions;
    } else {
      await client.connect(transport);
      ({ tools } = await client.listTools());
      instructions = client.getInstructions() ?? "";
    }
    const rows = tools.map((tool) => ({
      name: tool.name,
      wire: Buffer.byteLength(JSON.stringify(tool)),
      model: Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        }),
      ),
    }));
    return {
      profile: profile ?? "default",
      names: tools.map((tool) => tool.name).sort(),
      tools: rows.sort((a, b) => b.wire - a.wire),
      wire: Buffer.byteLength(JSON.stringify(tools)),
      model: rows.reduce((sum, row) => sum + row.model, 0),
      instructions: Buffer.byteLength(instructions),
    };
  } catch (error) {
    throw new Error(
      `${profile ?? "default"} profile did not list its tools: ${String(error)}\n${stderr.slice(0, 2000)}`,
    );
  } finally {
    await client.close().catch(() => {});
  }
}

const profiles = Object.keys(toolProfiles);
const releasedNames =
  productRuntime() === "rust"
    ? (await publicReleaseCatalog(root)).map((tool) => String(tool.name))
    : undefined;
const results = await Promise.all([
  measure(),
  ...profiles.map((profile) => measure(profile)),
]);
const failures: string[] = [];
// Static compiled registry reporting: no evaluator/worker/app/permissions.
if (productRuntime() === "rust") {
  const report = JSON.parse(
    execFileSync(
      productExecutable(root, "mcu-server"),
      ["--catalog", "--documentation", "--client", "tool-budget"],
      {
        env: {
          ...getDefaultEnvironment(),
          MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
        },
        encoding: "utf8",
        maxBuffer: 1_000_000,
      },
    ),
  ) as {
    documentation: {
      registryVersion: string;
      topics: {
        id: string;
        summary: string;
        methods: string[];
        text: string;
        bytes: number;
      }[];
      pages: {
        kind: string;
        topic: string;
        version: string;
        text: string;
        next: { after: string; version: string } | null;
      }[];
    };
  };
  const doc = report.documentation;
  const expected = [
    "bootstrap",
    "native",
    "images",
    "browser",
    "browser-playwright",
    "browser-services",
    "waits",
    "system",
    "workflows",
    "scripts",
    "runtime",
  ];
  if (
    !doc ||
    JSON.stringify(doc.topics.map((topic) => topic.id)) !==
      JSON.stringify(expected)
  )
    throw new Error("Compiled documentation topic coverage changed");
  const hash = createHash("sha256").update("mcu-documentation-registry-v1\0");
  const methods = new Set<string>();
  for (const topic of doc.topics) {
    const actual = Buffer.byteLength(topic.text);
    if (
      actual !== topic.bytes ||
      actual > (topic.id === "bootstrap" ? 6000 : 8000)
    )
      failures.push(topic.id + ": documentation byte budget/accounting failed");
    if (topic.id === "bootstrap" && actual >= 2905)
      failures.push(
        "Automatic bootstrap must improve on the 2,905-byte static baseline",
      );
    if (new Set(topic.methods).size !== topic.methods.length)
      failures.push(topic.id + ": duplicate callable inventory entries");
    for (const method of topic.methods) methods.add(method);
    for (const field of [
      topic.id,
      topic.summary,
      topic.methods.join(" "),
      topic.text,
    ]) {
      const length = Buffer.alloc(8);
      length.writeBigUInt64LE(BigInt(Buffer.byteLength(field)));
      hash.update(length);
      hash.update(field);
    }
  }
  if (hash.digest("hex") !== doc.registryVersion)
    failures.push(
      "Registry version must hash the entire ordered content generation",
    );
  for (const method of [
    "cua.getApp",
    "cua.getState",
    "cua.initialize",
    "cua.help",
    "cua.rewriteDocumentation",
    "cua.getBrowser",
    "cua.listBrowsers",
    "cua.listTabs",
    "cua.getTab",
    "cua.createBrowserTab",
    "cua.workflows.run",
    "cua.teach",
    "cua.runScript",
    "app.getAXState",
    "app.setValue",
    "app.getScreenshot",
  ])
    if (!methods.has(method))
      failures.push("Undiscoverable public method: " + method);
  if (!doc.pages.length || doc.pages.at(-1)?.next !== null)
    failures.push("Full documentation recovery must terminate");
  const full = doc.pages.map((page) => page.text).join("\n");
  const seen: string[] = [];
  for (const page of doc.pages) {
    if (
      page.kind !== "documentation" ||
      page.topic !== "guide" ||
      page.version !== doc.registryVersion ||
      Buffer.byteLength(page.text) > 16000
    )
      failures.push("Recovery page metadata/budget invalid");
    const included = doc.topics.filter((topic) =>
      page.text.includes(topic.text),
    );
    seen.push(...included.map((topic) => topic.id));
    if (
      page.next &&
      (page.next.version !== doc.registryVersion ||
        page.next.after !== included.at(-1)?.id)
    )
      failures.push(
        "Recovery cursor does not identify the last complete topic/generation",
      );
  }
  if (JSON.stringify(seen) !== JSON.stringify(expected))
    failures.push(
      "Recovery must contain every whole topic once, in registry order",
    );
  for (const topic of doc.topics)
    if (full.split(topic.text).length !== 2)
      failures.push("Recovery missing/duplicate topic: " + topic.id);
  console.log(
    "documentation: " +
      doc.topics.length +
      " topics, " +
      doc.pages.length +
      " bounded recovery pages, registry " +
      doc.registryVersion,
  );
}

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} KB`;
for (const result of results) {
  const cap = profileCaps[result.profile];
  const upfront = result.wire + result.instructions;
  console.log(
    `${productRuntime()} ${result.profile.padEnd(8)} ${String(result.names.length).padStart(3)} tools  ${kb(upfront).padStart(8)} with instructions (cap ${kb(cap)})  tools/list ${kb(result.wire)}  model-facing ${kb(result.model)}  ~${Math.round(upfront / 4 / 100) / 10}k tokens`,
  );
  if (upfront > cap)
    failures.push(
      `${result.profile}: ${upfront} bytes of tools/list and instructions exceeds ${cap}; largest: ${result.tools
        .slice(0, 5)
        .map((tool) => `${tool.name} ${tool.wire}`)
        .join(", ")}`,
    );
  const declared =
    result.profile === "full" && releasedNames
      ? releasedNames
      : result.profile === "default"
        ? toolProfiles.core
        : toolProfiles[result.profile as keyof typeof toolProfiles];
  if (declared) {
    const expected = [...declared].sort();
    if (JSON.stringify(expected) !== JSON.stringify(result.names))
      failures.push(
        `${result.profile}: publishes ${result.names.join(", ")}; declared ${expected.join(", ")}`,
      );
  }
  if (process.argv.includes("--report"))
    for (const tool of result.tools)
      console.log(
        `  ${tool.name.padEnd(28)} ${String(tool.wire).padStart(6)} ${String(tool.model).padStart(6)}`,
      );
}
if (productRuntime() === "rust") {
  for (const result of results) {
    const expected =
      result.profile === "full" ? 41 : result.profile === "js-only" ? 3 : 16;
    if (
      result.names.length !== expected ||
      result.names.some((name) => name.startsWith("mcu_rust_"))
    )
      failures.push(
        `${result.profile}: expected ${expected} public production tools, received ${result.names.join(", ")}`,
      );
  }
}
const full = results.find((result) => result.profile === "full");
for (const tool of full?.tools ?? []) {
  const cap = toolCaps[tool.name] ?? toolCap;
  if (tool.wire > cap)
    failures.push(`${tool.name}: ${tool.wire} bytes exceeds its cap ${cap}`);
}
if (failures.length) {
  console.error(`Tool budget exceeded:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
