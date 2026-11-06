import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appBinary } from "./rust-environment.js";
import {
  data,
  eventually,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

type Lab = Awaited<ReturnType<typeof setup>>;
type ClipboardItem = {
  entries: { mimeType: string; text?: string; base64?: string }[];
};
type Clipboard = (
  operation: Record<string, unknown>,
) => Promise<{ items?: ClipboardItem[]; text?: string }>;
type Observe = () => Promise<{
  observationId: string;
  elements: { id: string; identifier?: string }[];
}>;
type Pass = (name: string, result?: unknown) => void;

export async function verifyClipboardNewOwner(
  lab: Lab,
  clipboard: Clipboard,
  pass: Pass,
) {
  const child = spawn(appBinary(lab.root), ["--pasteboard-lease-child"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let events = "";
  child.stdout.on("data", (chunk) => {
    events += chunk;
  });
  try {
    child.stdin.write(
      `${JSON.stringify({ items: [{ entries: [{ mimeType: "text/plain", text: "temporary-replaced-owner" }] }] })}\n`,
    );
    await eventually(
      async () => events,
      (value) => value.includes('"event":"ready"'),
      "temporary clipboard owner ready",
    );
    await clipboard({ kind: "write_text", text: "user-clipboard-replacement" });
    await eventually(
      async () => child.exitCode !== null,
      Boolean,
      "child exits after losing clipboard ownership",
    );
    assert.equal(
      (await clipboard({ kind: "read_text" })).text,
      "user-clipboard-replacement",
    );
    assert(events.includes('"restoration":"preserved_new_owner"'));
    pass("clipboard lease never overwrites a replacement from another writer");
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
}

export async function verifyNativeRichPaste(
  lab: Lab,
  observe: Observe,
  clipboard: Clipboard,
  pass: Pass,
) {
  const pid = (await lab.readFixture()).pid;
  const status = data<{
    active: boolean;
    counts: Record<string, number>;
    targets: { pids: number[] }[];
  }>(await lab.call({ method: "focus_guard", action: "status" }));
  assert(
    status.active && status.targets.some((target) => target.pids.includes(pid)),
  );
  assert(
    Object.values(status.counts).every(
      (count) => Number.isInteger(count) && count >= 0,
    ),
  );
  const allowed = data<{ allowed: number; seconds: number }>(
    await lab.call({
      method: "focus_guard",
      action: "allow",
      target: { kind: "pid", pid },
      seconds: 0,
    }),
  );
  assert.deepEqual(allowed, { allowed: pid, seconds: 0.5 });
  const operator = data<{
    focusGuard: { targets: { pid: number; allowedRemainingMs: number }[] };
  }>(
    await lab.call({
      method: "operator_status",
      session_id: "system-a",
      target_key: null,
    }),
  );
  assert(
    operator.focusGuard.targets.some(
      (target) => target.pid === pid && target.allowedRemainingMs > 0,
    ),
  );
  pass(
    "focus guard status and clamped session allowance use actual native state",
    { status, allowed },
  );
  const fixture = async () =>
    (await lab.readFixture()) as unknown as {
      compatibilityClicks: number;
      compatibilityLastModifiers: number;
      compatibilityGlobalModifiers: number;
      compatibilityRich: string;
      compatibilityRichBold: boolean;
      compatibilityKeyDowns: number;
      compatibilityKeyUps: number;
      compatibilityLastKeyDown: Record<string, boolean | number>;
      compatibilityPasteCalls: number;
    };
  let observation = await observe();
  let element = observation.elements.find(
    (row) => row.identifier === "compat.increment",
  );
  assert(element);
  const clicks = (await fixture()).compatibilityClicks;
  const policyBefore = data<{
    inputPolicy: {
      jobsStarted: number;
      jobsFinished: number;
      readyHits: number;
    };
  }>(
    await lab.call({
      method: "worker_permissions",
      recheckScreenCapture: false,
    }),
  ).inputPolicy;
  assert(
    policyBefore.jobsStarted === policyBefore.jobsFinished &&
      policyBefore.jobsStarted >= 1,
    "passive target read completed classification before input",
  );
  const modifierRequest = {
    method: "compatibility_action",
    observationId: observation.observationId,
    target: { kind: "element", elementId: element.id },
    operation: {
      kind: "click",
      button: "left",
      count: 1,
      durationMs: 0,
      key: "not-a-key",
    },
  };
  assert.equal((await lab.call(modifierRequest)).ok, false);
  modifierRequest.operation.key = "shift";
  data(await lab.call(modifierRequest));
  const shifted = await eventually(
    fixture,
    (state) => state.compatibilityClicks === clicks + 1,
    "held modifier click delivered once",
  );
  assert(shifted.compatibilityLastModifiers & (1 << 17));
  assert.equal(shifted.compatibilityGlobalModifiers, 0);
  const policyAfter = data<{
    inputPolicy: {
      jobsStarted: number;
      jobsFinished: number;
      readyHits: number;
    };
  }>(
    await lab.call({
      method: "worker_permissions",
      recheckScreenCapture: false,
    }),
  ).inputPolicy;
  assert.equal(
    policyAfter.jobsStarted,
    policyBefore.jobsStarted,
    "input launches no bundle-classification filesystem job",
  );
  assert.equal(policyAfter.jobsFinished, policyBefore.jobsFinished);
  assert(
    policyAfter.readyHits > policyBefore.readyHits,
    "input uses the process-identity cache",
  );
  pass("held click modifiers reach native events and release without replay");
  await lab.operatorCommand({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 0,
  });
  for (const format of ["html", "md"] as const) {
    observation = await observe();
    element = observation.elements.find(
      (row) => row.identifier === "compat.rich",
    );
    assert(element);
    data(
      await lab.call({
        method: "compatibility_action",
        observationId: observation.observationId,
        target: { kind: "element", elementId: element.id },
        operation: {
          kind: "click",
          button: "left",
          count: 1,
          durationMs: 0,
          delivery: "foreground_lease",
        },
      }),
    );
    observation = await observe();
    element = observation.elements.find(
      (row) => row.identifier === "compat.rich",
    );
    assert(element);
    if (format === "md") {
      data(
        await lab.call({
          method: "set_value",
          observationId: observation.observationId,
          elementId: element.id,
          text: "",
        }),
      );
      observation = await observe();
    }
    const before = (await clipboard({ kind: "read" })).items;
    const keyDownsBefore = (await fixture()).compatibilityKeyDowns;
    const text =
      format === "html"
        ? "<b>rich-html-marker</b>"
        : "**rich-markdown-marker**";
    const result = data<{
      paste: { verified: boolean; clipboardRestoration: string };
      effect?: { kind: string };
    }>(
      await lab.call(
        {
          method: "compatibility_action",
          observationId: observation.observationId,
          target: { kind: "focused" },
          operation: {
            kind: "paste",
            text,
            format,
            delivery: "foreground_lease",
          },
        },
        "system-a",
        15000,
      ),
    );
    if (!result.paste.verified) {
      const state = await fixture();
      assert.fail(
        `${format} paste unverified: ${JSON.stringify({
          keyDownsBefore,
          keyDowns: state.compatibilityKeyDowns,
          lastKeyDown: state.compatibilityLastKeyDown,
          pasteCalls: state.compatibilityPasteCalls,
          richLength: state.compatibilityRich.length,
          effect: result.effect?.kind,
          restoration: result.paste.clipboardRestoration,
        })}`,
      );
    }
    assert.equal(result.paste.clipboardRestoration, "restored");
    const actual = await eventually(
      fixture,
      (state) =>
        state.compatibilityRich.includes(
          format === "html" ? "rich-html-marker" : "rich-markdown-marker",
        ),
      "native rich editor applied paste",
    );
    assert(
      actual.compatibilityRichBold,
      `${format} paste carries an actual bold font`,
    );
    assert(
      !actual.compatibilityRich.includes(format === "html" ? "<b>" : "**"),
    );
    assert.deepEqual((await clipboard({ kind: "read" })).items, before);
    pass(
      `${format} paste preserves native rich styling and restores every clipboard format`,
      result,
    );
  }
  observation = await observe();
  const beforeHold = await fixture();
  const held = await lab.call(
    {
      method: "compatibility_action",
      observationId: observation.observationId,
      target: { kind: "focused" },
      operation: { kind: "key", key: "shift+a", durationMs: 120000 },
    },
    "system-a",
    8000,
    async () => {
      await eventually(
        fixture,
        (state) =>
          state.compatibilityKeyDowns === beforeHold.compatibilityKeyDowns + 1,
        "actual native keydown before cancelling long hold",
      );
    },
  );
  assert.equal(held.ok, false);
  assert.equal(held.error?.outcome, "unknown");
  assert(
    ["physical_input_interrupted", "cancelled_after_dispatch"].includes(
      held.error?.code ?? "",
    ),
    JSON.stringify(held),
  );
  const released = await eventually(
    fixture,
    (state) => state.compatibilityKeyUps === beforeHold.compatibilityKeyUps + 1,
    "cancelled long hold posts exactly one native keyup",
  );
  assert.equal(released.compatibilityGlobalModifiers, 0);
  pass(
    "120-second key contract cancels after actual dispatch and releases held input once",
    held,
  );
}
