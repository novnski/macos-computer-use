// Rust foundation E2E. It runs only in a test VM through scripts/vm-e2e.ts and leaves a compact,
// repeatable artifact containing the negotiated MCP catalog, tool result and structured trace.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { schemaAcceptsBoolean } from "./rust-type-text-d3-schema.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-foundation-${Date.now()}`);
const traceDirectory = resolve(artifact, "private");
const traceFile = resolve(traceDirectory, "trace.jsonl");
const binary =
  process.env.MACOS_COMPUTER_USE_RUST_SERVER ??
  resolve(root, "dist/mcu-server");

await mkdir(traceDirectory, { recursive: true, mode: 0o700 });
await chmod(traceDirectory, 0o700);

const transport = new StdioClientTransport({
  command: binary,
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
    MACOS_COMPUTER_USE_RUN_ID: "rust-foundation-e2e",
    MACOS_COMPUTER_USE_SUITE: "rust-foundation",
    MACOS_COMPUTER_USE_TASK_ID: "mcp-conformance",
    MACOS_COMPUTER_USE_EPISODE_ID: "single",
  }),
  stderr: "pipe",
});
const client = new Client({ name: "rust-foundation-e2e", version: "1" });

let catalog: Awaited<ReturnType<typeof client.listTools>> | undefined;
let result: Awaited<ReturnType<typeof client.callTool>> | undefined;
try {
  await client.connect(transport);
  catalog = await client.listTools();
  assert.deepEqual(
    catalog.tools.map((tool) => tool.name),
    [
      "mcu_migration_status",
      "mcu_rust_ax_action",
      "mcu_rust_batch",
      "mcu_rust_blockers",
      "mcu_rust_click",
      "mcu_rust_display_screenshot",
      "mcu_rust_drag",
      "mcu_rust_insert_text",
      "mcu_rust_js",
      "mcu_rust_js_reset",
      "mcu_rust_menu",
      "mcu_rust_move",
      "mcu_rust_observe",
      "mcu_rust_operator_status",
      "mcu_rust_permissions",
      "mcu_rust_press",
      "mcu_rust_press_key",
      "mcu_rust_recording_start",
      "mcu_rust_recording_status",
      "mcu_rust_recording_stop",
      "mcu_rust_screenshot",
      "mcu_rust_scroll",
      "mcu_rust_select_text",
      "mcu_rust_set_value",
      "mcu_rust_turn_ended",
      "mcu_rust_type_text",
      "mcu_rust_wait",
      "mcu_rust_workflow",
    ],
    "the migration probe publishes only its explicit migration tools",
  );
  const typedText = catalog.tools.find(
    (tool) => tool.name === "mcu_rust_type_text",
  );
  const permissions = catalog.tools.find(
    (tool) => tool.name === "mcu_rust_permissions",
  );
  assert.ok(permissions);
  assert.equal(permissions.annotations?.readOnlyHint, true);
  assert.equal(permissions.inputSchema.additionalProperties, false);
  assert.ok(typedText, "the Rust typed-text tool is published");
  const typedTextSchema = typedText.inputSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  assert.deepEqual(typedTextSchema.required?.slice().sort(), [
    "observation_id",
    "text",
  ]);
  assert.deepEqual(Object.keys(typedTextSchema.properties ?? {}).sort(), [
    "disable_substitutions",
    "expected_element_id",
    "foreground",
    "mode",
    "observation_id",
    "overwrite",
    "text",
    "text_route",
  ]);
  assert.match(typedText.description ?? "", /Secure fields refuse/);
  assert.match(typedText.description ?? "", /verified=true/);
  assert.match(typedText.description ?? "", /never(?: be)? replay/);
  assert.match(typedText.description ?? "", /text_route=auto.*keys/);
  assert.match(typedText.description ?? "", /foreground=lease/);
  const schemaText = JSON.stringify(typedTextSchema);
  assert.match(schemaText, /"keys"/);
  assert.match(schemaText, /"lease"/);
  assert.ok(
    schemaAcceptsBoolean(typedTextSchema.properties?.disable_substitutions),
    "D3 publishes the optional substitution-suspension Boolean",
  );
  const stale = await client.callTool({
    name: "mcu_rust_type_text",
    arguments: {
      observation_id: "00000000-0000-4000-8000-000000000000",
      text: "x",
      disable_substitutions: true,
    },
  });
  assert.equal(
    stale.isError,
    true,
    "a nonexistent observation refuses D3 typing",
  );
  assert.match(
    stale.content.find((item) => item.type === "text")?.text ?? "",
    /stale_observation/,
    "D3's option is accepted before the engine refuses the missing observation",
  );
  let unsupportedText = "";
  let unsupported: Awaited<ReturnType<typeof client.callTool>> | undefined;
  try {
    unsupported = await client.callTool({
      name: "mcu_rust_type_text",
      arguments: {
        observation_id: "00000000-0000-4000-8000-000000000000",
        text: "x",
        unknown_substitution_policy: true,
      },
    });
  } catch (error) {
    unsupportedText = String(error);
  }
  if (unsupported) {
    assert.equal(unsupported.isError, true, "unknown options are rejected");
    unsupportedText =
      unsupported.content.find((item) => item.type === "text")?.text ?? "";
  }
  assert.ok(
    !unsupportedText.includes("stale_observation"),
    "unknown option reached the engine",
  );
  assert.match(unsupportedText, /unknown field|invalid.*param|invalid.*input/i);
  result = await client.callTool({
    name: "mcu_migration_status",
    arguments: {},
  });
  const text = result.content.find((item) => item.type === "text")?.text;
  assert.ok(text, "migration status returns text content");
  assert.deepEqual(JSON.parse(text), {
    runtime: "rust",
    phase: "native_read_path",
    productionReady: false,
    legacyFallbacks: 0,
    telemetrySchema: 2,
  });
} finally {
  await client.close().catch(() => {});
}

const trace = (await readFile(traceFile, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
assert.ok(
  trace.some((event) => event.event === "server_start"),
  "trace records server startup",
);
assert.ok(
  trace.some(
    (event) =>
      event.event === "span_end" &&
      (event.fields as Record<string, unknown>)?.operation ===
        "mcp.migration_status" &&
      (event.fields as Record<string, unknown>)?.outcome === "success",
  ),
  "trace correlates the successful tool span",
);
assert.ok(
  trace.every(
    (event) =>
      event.runId === undefined || event.runId === "rust-foundation-e2e",
  ),
  "trace includes only the configured safe run label",
);

const evidence = {
  outcome: "passed",
  binary,
  tools: catalog?.tools.map((tool) => tool.name),
  result,
  traceEvents: trace.length,
  traceFile,
};
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(evidence, null, 2)}\n`,
);
console.log(`rust foundation passed: ${artifact}`);
