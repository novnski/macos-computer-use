// VM-only integration assertions used by the real capture and guarded-typing fixture suites.
// Failures: JS generation control cancels native lifetime/observations, captures reset bindings,
// or the combined server no longer starts/restores the independent substitution owner.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import {
  eventually,
  requireSuccess,
  resultText,
  type ToolReply,
} from "./rust-type-text-d2-core.js";
import type { Substitutions } from "./rust-type-text-d3-protocol.js";
import { schemaAcceptsBoolean } from "./rust-type-text-d3-schema.js";

async function changeJavascriptGeneration(
  client: Client,
  mode: "timeout" | "reset",
) {
  const reply = await client.callTool({
    name: mode === "timeout" ? "mcu_rust_js" : "mcu_rust_js_reset",
    arguments:
      mode === "timeout" ? { code: "while (true) {}", timeout_ms: 80 } : {},
  });
  if (mode === "timeout") {
    assert.equal(reply.isError, true);
    assert.match(resultText(reply), /timeout:.*timed out/);
  } else {
    assert.notEqual(reply.isError, true, resultText(reply));
  }
}

async function prepare(client: Client) {
  await changeJavascriptGeneration(client, "timeout");
  await changeJavascriptGeneration(client, "reset");
  const reply = await client.callTool({
    name: "mcu_rust_js",
    arguments: { code: "const captureMarker = 'native-capture-alive'" },
  });
  assert.notEqual(reply.isError, true, resultText(reply));
}

async function verify(client: Client, app: string) {
  const focused = await client.callTool(
    { name: "mcu_rust_screenshot", arguments: { app } },
    { timeout: 15_000 },
  );
  assert.equal(focused.isError, false, JSON.stringify(focused));
  const reply = await client.callTool({
    name: "mcu_rust_js",
    arguments: { code: "captureMarker" },
  });
  assert.notEqual(reply.isError, true, resultText(reply));
  assert.equal(
    resultText(reply),
    "native-capture-alive",
    "native capture preserves the separate persistent JavaScript context",
  );
  return {
    timeout: "timeout",
    reset: "succeeded",
    exactPixelCapture: "succeeded",
    bindingAfterCapture: "preserved",
  };
}

export const captureJs = { prepare, verify };

export async function verifySubstitutionSchema(client: Client) {
  const tools = await client.listTools();
  const tool = tools.tools.find((item) => item.name === "mcu_rust_type_text");
  assert.ok(
    schemaAcceptsBoolean(tool?.inputSchema.properties?.disable_substitutions),
    "D3 schema has no disable_substitutions boolean",
  );
  return { schemaAccepted: true };
}

type NativeOwner = {
  client: Client;
  focusFollow: () => Promise<void>;
  observed: () => Promise<{ observationId: string }>;
  call: (observationId: string, text: string) => Promise<ToolReply>;
  report: (reply: ToolReply) => Substitutions;
  state: () => Promise<{ follow: string }>;
  requireRestored: () => Promise<unknown>;
  noJournal: () => Promise<unknown>;
};

export async function verifyJavascriptNativeOwner(h: NativeOwner) {
  const modes: Record<string, unknown>[] = [];
  for (const mode of ["timeout", "reset"] as const) {
    await h.focusFollow();
    const observation = await h.observed();
    await changeJavascriptGeneration(h.client, mode);
    const text = `D3-JS-${mode}-${Date.now()}`;
    const reply = await h.call(observation.observationId, text);
    const result = requireSuccess(reply, `guarded insertion after JS ${mode}`);
    const substitutions = h.report(reply);
    assert.ok(
      result.typing?.verified === true &&
        substitutions.suspension === "app_domain" &&
        substitutions.restoration === "restored",
      "JavaScript generation control invalidated native observation or owner",
    );
    await eventually(h.state, (s) => s.follow === text, "D3 JS exact readback");
    await h.requireRestored();
    await h.noJournal();
    modes.push({
      mode,
      substitutions,
      valueSha256: createHash("sha256").update(text).digest("hex"),
    });
  }
  return { modes };
}
