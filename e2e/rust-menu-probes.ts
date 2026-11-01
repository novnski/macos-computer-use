// VM-only native fault scenarios shared by rust-menus; importing this module starts no UI.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { actionLockAvailable } from "./action-lock.js";
import { verifyEmbeddedCancellation } from "./rust-rm044-embedded-cancel.js";
import { saturateEngineConnections } from "./rust-workflows-wire.js";

export type MenuProbeState = {
  invocations: { name: string; active: boolean }[];
  menuEvents: { event: string; tracking?: boolean }[];
  menuProbeMode: string;
  menuProbeReads: number;
  menuProbeStarted: boolean;
  menuProbeCompleted: boolean;
  menuProbeReplacedAncestor: boolean;
  menuChildCountReads: number;
  menuFullChildrenReads: number;
  menuChildRangeReads: { index: number; maxCount: number }[];
  menuShortcutReads: number;
  menuDispatchStarted: boolean;
  menuDispatchCompleted: boolean;
  menuActivationRequests: number;
  menuActivationObservations: number;
  menuActivationRequestedAt: number;
  menuActivationObservedAt: number;
  menuActivationExitStatus: number;
  menuActivationError: string;
};

export async function verifyMenuActivation(context: {
  client: Client;
  fixturePid: number;
  readState: () => Promise<MenuProbeState & { pid: number }>;
  invoke: (path: string[], invocation: string) => Promise<unknown>;
  records: Record<string, unknown>[];
}) {
  const before = await context.readState();
  const evidence: Record<string, unknown> = {
    scenario: "menu command requests LaunchServices activation",
    before,
  };
  context.records.push(evidence);
  await context.invoke(["Actions", "Activating Command"], "activating");
  const activated = await eventually(
    async () => {
      const state = await context.readState();
      evidence.native = state;
      assert.equal(state.menuActivationError, "");
      assert.ok([-1, 0].includes(state.menuActivationExitStatus));
      return state;
    },
    (state) =>
      state.menuActivationRequests === before.menuActivationRequests + 1 &&
      state.menuActivationObservations > before.menuActivationObservations &&
      state.menuActivationExitStatus === 0,
    "native fixture observed the command's activation, beyond its open request",
  );
  assert.equal(
    activated.pid,
    context.fixturePid,
    "the existing fixture activated",
  );
  assert.ok(
    activated.menuActivationObservedAt >= activated.menuActivationRequestedAt,
  );
  const restored = await eventually(
    async () => {
      const status = await context.client.callTool(
        { name: "mcu_rust_operator_status", arguments: {} },
        { timeout: 30_000 },
      );
      const text =
        status.content.find((item) => item.type === "text")?.text ?? "";
      assert.equal(status.isError, false, text);
      return JSON.parse(text) as {
        focusGuard?: {
          events?: { kind: string; targetPid: number; restored?: boolean }[];
        };
      };
    },
    (status) =>
      status.focusGuard?.events?.some(
        (event) =>
          event.kind === "target_self_activated" &&
          event.targetPid === context.fixturePid &&
          event.restored,
      ) === true,
    "focus guard restored activating command",
  );
  evidence.focusGuard = restored.focusGuard;
}

export async function stageMenuFixture(root: string, directory: string) {
  const source = resolve(directory, "AXActionsMenuFixture.swift");
  const parts = await Promise.all(
    [
      "AXActionsFixture.swift",
      "AXActionsMenuProbes.swift",
      "AXActionsMenuResources.swift",
    ].map((name) => readFile(resolve(root, "e2e", name), "utf8")),
  );
  await writeFile(source, `${parts.join("\n")}\n`);
  return source;
}

export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 8_000;
  let value = await read();
  while (!test(value)) {
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(25);
    value = await read();
  }
  return value;
}

type ProbeContext = {
  client: Client;
  bundleId: string;
  fixtureState: string;
  tracePath: string;
  engineSocket: string;
  readState: () => Promise<MenuProbeState>;
  call: (args: Record<string, unknown>) => ReturnType<Client["callTool"]>;
  resultText: (reply: { content: { type: string; text?: string }[] }) => string;
  refuse: (args: Record<string, unknown>, error: RegExp) => Promise<void>;
  invoke: (path: string[], invocation: string) => Promise<MenuProbeState>;
  records: Record<string, unknown>[];
};

export async function runMenuProbes(context: ProbeContext) {
  const {
    client,
    bundleId,
    readState,
    call,
    resultText,
    refuse,
    invoke,
    records,
  } = context;
  const probe = async (mode: string) => {
    await writeFile(`${context.fixtureState}.cmd`, `menu-probe ${mode}\n`);
    await eventually(
      readState,
      (state) => state.menuProbeMode === mode && !state.menuProbeStarted,
      `menu probe armed: ${mode}`,
    );
  };

  await probe("wide-children");
  const bounded = await call({
    action: "list",
    menu: "Resource Probes",
    limit: 2,
  });
  assert.equal(bounded.isError, false, resultText(bounded));
  const boundedListing = JSON.parse(resultText(bounded));
  assert.equal(boundedListing.items.length, 2);
  assert.equal(boundedListing.truncated, true);
  const bounds = await readState();
  assert.ok(
    bounds.menuChildCountReads > 0,
    "real AX child count callback was used",
  );
  assert.ok(
    bounds.menuChildRangeReads.length > 0,
    "real AX child range callback was used",
  );
  assert.ok(
    bounds.menuChildRangeReads.every(
      (range) => range.index === 0 && range.maxCount <= 3001,
    ),
  );
  assert.equal(
    bounds.menuFullChildrenReads,
    0,
    "never request the entire child array",
  );
  records.push({ resourceBounds: bounds, boundedListing });

  await probe("changing-children");
  await refuse(
    { action: "list", menu: "Resource Probes", limit: 2 },
    /menu_search_incomplete/,
  );
  records.push({ changedChildCount: await readState() });

  for (const mode of [
    "oversized-shortcut",
    "multiple-shortcut",
    "control-shortcut",
    "unicode-shortcut",
  ]) {
    await probe(mode);
    const result = await call({ action: "list", menu: "Resource Probes" });
    assert.equal(result.isError, false, resultText(result));
    const listing = JSON.parse(resultText(result));
    const state = await readState();
    assert.ok(
      state.menuShortcutReads > 0,
      "real AX shortcut callback was read",
    );
    const resource = listing.items.find(
      (item: { title: string }) => item.title === "Resource Command",
    );
    assert.ok(resource);
    assert.equal(
      resource.shortcut,
      mode === "unicode-shortcut" ? "cmd+😀" : null,
    );
    assert.ok(
      Buffer.byteLength(resultText(result)) < 4096,
      "row limits also bound shortcut payloads",
    );
    assert.ok(!resultText(result).includes("shortcut-private-8361"));
    records.push({ mode, shortcutState: state, listing });
  }
  await probe("normal");

  // A real native AX callback stalls; preserve timing and native fault evidence together.
  for (const [action, mode] of [
    ["list", "stall-first"],
    ["invoke", "stall-first"],
    ["invoke", "stall-second"],
  ] as const) {
    await probe(mode);
    const before = (await readState()).invocations.length;
    const started = performance.now();
    const args =
      action === "list"
        ? { action, menu: "Guard Probes" }
        : { action, path: ["Guard Probes", "Stalled Command"] };
    const result = await call(args);
    const elapsedMs = performance.now() - started;
    const atReply = await readState();
    assert.equal(result.isError, true, resultText(result));
    assert.match(resultText(result), /menu_search_incomplete/);
    assert.ok(elapsedMs < 2_800, `menu read hard wall: ${elapsedMs}ms`);
    assert.equal(
      atReply.menuProbeStarted,
      true,
      "real AX read reached the fault",
    );
    assert.equal(
      atReply.menuProbeCompleted,
      false,
      "caller did not await the stalled AX callback",
    );
    const late = await eventually(
      readState,
      (state) => state.menuProbeCompleted,
      "stalled AX callback returned",
    );
    assert.equal(
      late.invocations.length,
      before,
      "late native reply cannot dispatch",
    );
    records.push({
      args,
      mode,
      elapsedMs,
      error: resultText(result),
      atReply,
      late,
    });
    await probe("normal");
  }

  await probe("stall-second");
  const beforeCancel = (await readState()).invocations.length;
  const requestStartedAt = Date.now();
  const cancelled = new AbortController();
  const pending = client
    .callTool(
      {
        name: "mcu_rust_menu",
        arguments: {
          app: bundleId,
          action: "invoke",
          path: ["Guard Probes", "Stalled Command"],
        },
      },
      { timeout: 30_000, signal: cancelled.signal },
    )
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
  await eventually(
    readState,
    (state) => state.menuProbeStarted,
    "second invoke read entered fault",
  );
  // Hold enough private peers to reach the real connection gate. Only closure of the
  // invoke's own socket can cancel when a separate cancel connection is refused.
  const releaseConnections = await saturateEngineConnections(
    context.engineSocket,
  );
  const evidence: Record<string, unknown> = {
    scenario: "saturated menu cancellation through the active socket",
    requestStartedAt,
    saturation: releaseConnections.receipt,
    tracePath: context.tracePath,
    traceEvidence: {
      status: "unverified: requires clean shutdown and complete trace",
    },
  };
  records.push(evidence);
  const { cancelledReply, cancelMs } = await (async () => {
    try {
      const lockHeldBeforeAbort = !(await actionLockAvailable());
      evidence.lockHeldBeforeAbort = lockHeldBeforeAbort;
      assert(
        lockHeldBeforeAbort,
        "native stalled invoke still owns the action lock",
      );
      const nativeAtAbort = await readState();
      evidence.nativeAtAbort = nativeAtAbort;
      assert.equal(
        nativeAtAbort.menuProbeCompleted,
        false,
        "native callback remains stalled at saturation",
      );
      assert.equal(releaseConnections.receipt.unexpectedClosures, 0);
      assert.equal(releaseConnections.receipt.unexpectedReplies, 0);
      evidence.cancelledAt = Date.now();
      const cancelStarted = performance.now();
      cancelled.abort();
      const cancelledReply = await pending;
      evidence.cancellation = cancelledReply;
      assert(
        "error" in cancelledReply,
        "SDK cancellation must beat the native terminal",
      );
      await eventually(
        actionLockAvailable,
        Boolean,
        "saturated cancelled invoke releases the native action lock",
      );
      const cancelMs = performance.now() - cancelStarted;
      evidence.cancelMs = cancelMs;
      evidence.lockReleasedAt = Date.now();
      const nativeAtRelease = await readState();
      evidence.nativeAtRelease = nativeAtRelease;
      assert.equal(
        nativeAtRelease.menuProbeCompleted,
        false,
        "native engine released mutation authority before the stalled callback returned",
      );
      assert.ok(cancelMs < 1_000, `engine cancelled promptly: ${cancelMs}ms`);
      assert.equal(releaseConnections.receipt.unexpectedClosures, 0);
      assert.equal(releaseConnections.receipt.unexpectedReplies, 0);
      return { cancelledReply, cancelMs };
    } finally {
      releaseConnections();
    }
  })();
  assert.equal((await readState()).menuProbeCompleted, false);
  const afterCancel = await eventually(
    readState,
    (state) => state.menuProbeCompleted,
    "cancelled AX callback returned",
  );
  assert.equal(
    afterCancel.invocations.length,
    beforeCancel,
    "cancelled late reply cannot dispatch",
  );
  Object.assign(evidence, {
    cancellation: cancelledReply,
    cancelMs,
    afterCancel,
  });
  await probe("normal");
  await invoke(["Actions", "Delegate Command"], "delegate");

  await probe("replace-ancestor");
  await refuse(
    { action: "invoke", path: ["Guard Probes", "Stalled Command"] },
    /menu_changed/,
  );
  assert.equal((await readState()).menuProbeReplacedAncestor, true);
  await probe("disable-ancestor");
  await refuse(
    { action: "invoke", path: ["Guard Probes", "Stalled Command"] },
    /menu_item_disabled/,
  );
  await probe("normal");
  await invoke(["Guard Probes", "Stalled Command"], "delegate");
  await verifyEmbeddedCancellation({
    bundleId,
    fixtureState: context.fixtureState,
    readState,
    probe,
    records,
  });
}

// Call only after a clean host exit has flushed telemetry. A naturally timed-out menu read can
// release the same lock; the exact span's final classification prevents that false positive.
export function verifyMenuCancellationTrace(
  trace: string,
  records: Record<string, unknown>[],
) {
  const evidence = records.filter(
    (record) =>
      record.scenario ===
      "saturated menu cancellation through the active socket",
  );
  assert.equal(evidence.length, 1);
  const record = evidence[0];
  assert(record);
  assert.equal(typeof record.requestStartedAt, "number");
  assert.equal(typeof record.cancelledAt, "number");
  type Event = {
    event: string;
    traceId?: string;
    spanId?: string;
    unixMicros: number;
    fields?: { operation?: string; outcome?: string };
  };
  const events = trace
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Event);
  const starts = events.filter(
    (event) =>
      event.event === "span_start" &&
      event.fields?.operation === "engine.menu_invoke" &&
      event.unixMicros >= Number(record.requestStartedAt) * 1000 &&
      event.unixMicros <= (Number(record.cancelledAt) + 1) * 1000,
  );
  record.traceEvidence = { status: "read_after_graceful_shutdown", starts };
  assert.equal(
    starts.length,
    1,
    "exact native cancellation phase has one request span",
  );
  const start = starts[0];
  assert(start?.traceId && start.spanId);
  const terminal = events.find(
    (event) =>
      event.event === "span_end" &&
      event.traceId === start.traceId &&
      event.spanId === start.spanId,
  );
  const traceEvidence = {
    status: "observed_after_graceful_shutdown",
    start,
    terminal,
  };
  record.traceEvidence = traceEvidence;
  assert.equal(
    terminal?.fields?.outcome,
    "cancelled",
    "lock release belongs to cancellation, not a natural AX timeout",
  );
  traceEvidence.status = "verified";
}
