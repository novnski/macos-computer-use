import { execFileSync } from "node:child_process";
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
import { productExecutable, productRuntime } from "./product-entrypoints.js";

const root = resolve(import.meta.dir, "..");
/**
 * Caps on the whole tools/list JSON in bytes, the figure eval-bench reports (~4 bytes per
 * token). The default (core) stays within ~45 KB / ~12k tokens; full and js-only are capped so
 * growth there is a decision, not an accident.
 */
const profileCaps: Record<string, number> = {
  default: 45_000,
  core: 45_000,
  full: 95_000,
  "js-only": 2_500,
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
    } else {
      await client.connect(transport);
      ({ tools } = await client.listTools());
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
const results = await Promise.all([
  measure(),
  ...profiles.map((profile) => measure(profile)),
]);
const failures: string[] = [];
const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} KB`;
for (const result of results) {
  const cap = profileCaps[result.profile];
  console.log(
    `${productRuntime()} ${result.profile.padEnd(8)} ${String(result.names.length).padStart(3)} tools  ${kb(result.wire).padStart(8)} (cap ${kb(cap)})  model-facing ${kb(result.model)}  ~${Math.round(result.wire / 4 / 100) / 10}k tokens`,
  );
  if (result.wire > cap)
    failures.push(
      `${result.profile}: ${result.wire} bytes exceeds ${cap}; largest: ${result.tools
        .slice(0, 5)
        .map((tool) => `${tool.name} ${tool.wire}`)
        .join(", ")}`,
    );
  const declared =
    result.profile === "default"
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
      result.profile === "full" ? 42 : result.profile === "js-only" ? 3 : 18;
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
