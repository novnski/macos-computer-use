import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { Elicitation } from "./consent.js";
export async function scenario7(suiteContext: {
  makeClient: typeof import("./consent.js").makeClient;
  a: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
    ) => Promise<{
      ok: boolean;
      data: Record<string, unknown>;
      error:
        | { code: string; message: string; details?: Record<string, unknown> }
        | undefined;
      texts: string[];
      ms: number;
    }>;
    elicitations: Elicitation[];
    name: string;
  };
  key: typeof import("./consent.js").key;
  sleep: typeof import("./consent.js").sleep;
  settings: typeof import("./consent.js").settings;
  check: typeof import("./consent.js").check;
}) {
  const { makeClient, a, key, sleep, settings, check } = suiteContext;

  const observer = await makeClient("blocklist-observer");
  let observed = await a.call("macos_observe", { app: key("plain") });
  for (let i = 0; i < 12 && !observed.ok; i++) {
    await sleep(250);
    observed = await a.call("macos_observe", { app: key("plain") });
  }
  assert.ok(observed.ok, "fixture is unblocked before starting the batch");
  const pending = a.call("macos_batch", {
    app: key("plain"),
    observationId: observed.data.observationId,
    steps: [{ type: "wait", ms: 6000 }],
    finalCapture: true,
  });
  try {
    await sleep(500);
    await settings({
      blockedApps: [{ key: key("plain"), name: "Consent Plain" }],
    });
    let denied = await observer.call("macos_observe", {
      app: key("plain"),
    });
    for (let i = 0; i < 12 && denied.error?.code !== "consent_denied"; i++) {
      await sleep(250);
      denied = await observer.call("macos_observe", { app: key("plain") });
    }
    check(
      "another client observes the new block during the batch",
      denied.error?.code === "consent_denied",
      denied,
    );
    const result = await pending;
    const steps = result.data.steps as
      | { status: string; dispatched?: boolean; error?: { code: string } }[]
      | undefined;
    const final = result.data.finalCapture as
      | { error?: { code: string }; skipped?: string; screenshot?: unknown }
      | undefined;
    // The engine re-checks the block during the wait, so the step may stop early (refused,
    // never dispatched). Either way the final capture is refused or skipped for the block.
    const step = steps?.[0];
    check(
      "the in-flight batch final capture respects the new block",
      (step?.status === "waited" ||
        (step?.status === "failed" &&
          step.dispatched === false &&
          step.error?.code === "consent_denied")) &&
        (final?.error?.code === "consent_denied" ||
          final?.skipped === "consent_denied") &&
        !final?.screenshot,
      result,
    );
  } finally {
    await pending.catch(() => {});
    await settings({});
  }
}
