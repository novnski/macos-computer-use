// Pure harness helpers only; the VM-gated documentation suite owns execution and artifacts.
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";

type Reply = Awaited<ReturnType<Client["callTool"]>>;
const texts = (result: Reply) =>
  result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
const text = (result: Reply) => texts(result).join("\n");

// Compare grant/policy/readiness semantics; elapsed input time and TTL cache warmth are
// observation metadata. Raw before/after reports remain in transcript.jsonl.
export function permissionSemantics(result: Reply) {
  const report = structuredClone(
    result.structuredContent ?? JSON.parse(text(result)),
  ) as {
    ok?: unknown;
    data?: Record<string, unknown>;
  };
  assert.equal(
    report.ok,
    true,
    "permission observer returned a successful report",
  );
  assert(report.data, "permission report contains actual data");
  assert.equal(
    report.data.accessibility,
    true,
    "actual Accessibility grant retained",
  );
  assert.equal(
    report.data.screenRecording,
    true,
    "actual Screen Recording grant retained",
  );
  assert.equal(
    report.data.passive,
    true,
    "observer never requests an active permission probe",
  );
  delete report.data.secondsSinceUserPointerMove;
  const cache = report.data.policyCache as Record<string, unknown> | undefined;
  if (cache) delete cache.warm;
  return report;
}

export async function verifyNativeErrorMetadata(
  client: Client,
  run: (client: Client, code: string) => Promise<Reply>,
) {
  // Real native refusal through public MCP: preserve the original object/message/details
  // while permitting the presentation-code assignment used by native normalization.
  const errorMetadata = await run(
    client,
    `var c1Refusal;
    try { await cua.call("native.observe", {
      app: "C1 absent error-metadata application", limit: 1, max_depth: 1
    }); } catch (error) { c1Refusal = error; }
    if (!c1Refusal) throw new Error("expected missing-native-app refusal");
    var c1OriginalMessage = c1Refusal.message;
    var c1OriginalDetails = c1Refusal.details;
    var c1OriginalCode = c1Refusal.code;
    c1Refusal.code = "app_not_running";
    nodeRepl.write(JSON.stringify({
      originalCode: c1OriginalCode, code: c1Refusal.code,
      nativeCode: c1Refusal.details?.nativeCode,
      messagePreserved: c1Refusal.message === c1OriginalMessage,
      detailsPreserved: c1Refusal.details === c1OriginalDetails,
      delivery: c1Refusal.details?.delivery,
      requiresObservation: c1Refusal.details?.requiresObservation,
      guidance: c1OriginalMessage.includes("observe before continuing") &&
        c1OriginalMessage.includes("do not replay automatically"),
      writable: Object.getOwnPropertyDescriptor(c1Refusal, "code").writable
    }));`,
  );
  const metadataText = texts(errorMetadata).find((value) =>
    value.startsWith("{"),
  );
  assert(metadataText, "native error metadata reached the public result");
  assert.deepEqual(JSON.parse(metadataText), {
    originalCode: "native_error",
    code: "app_not_running",
    nativeCode: "application_not_found",
    messagePreserved: true,
    detailsPreserved: true,
    delivery: "not_delivered",
    requiresObservation: false,
    guidance: true,
    writable: true,
  });
}
