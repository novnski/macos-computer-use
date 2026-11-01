// VM-only positive control for a source-bound OCR batch. One action, never replayed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eventually } from "./batch-support.js";
import { engineWire } from "./rust-recording-wire.js";

type State = { sentinel: number; events: { name: string }[] };
type Raw = {
  ok: boolean;
  data?: {
    method?: string;
    data?: {
      observation?: { observationId: string; truncated: boolean };
      ocr?: { lines: { id: string; text: string }[] };
      status?: string;
      error?: { code?: string; outcome?: string };
      steps?: { status?: string; dispatched?: boolean }[];
    };
  };
  error?: { code?: string; outcome?: string };
};

export async function batchVisualSourceSuccess(context: {
  engineSocket: string;
  pid: number;
  dir: string;
  command: (value: string) => Promise<unknown>;
  readState: () => Promise<State>;
}) {
  const { engineSocket, pid, dir, command, readState } = context;
  const session = `batch-visual-success-${randomUUID()}`;
  const wire = engineWire(engineSocket);
  const evidence: Record<string, unknown> = {
    session,
    scope: "uncontended real OCR batch, one input attempt",
  };
  const call = async (request: Record<string, unknown>) =>
    (await wire.call(session, request).reply) as unknown as Raw;
  let request: ReturnType<typeof wire.call> | undefined;
  let pending: Promise<Raw> | undefined;
  let settled = false;
  let failure: unknown;
  let failed = false;
  let cleanupFailure: Error | undefined;
  let artifactFailure: unknown;
  let artifactFailed = false;
  try {
    assert.equal((await call({ method: "session_connected" })).ok, true);
    await command("reset");
    const before = await readState();
    const read = await call({
      method: "perceive",
      observe: {
        target: { kind: "pid", pid },
        limit: 500,
        maxDepth: 30,
        includeBlockers: false,
        requestWebAccessibility: false,
      },
      text: { level: "fast" },
      includeScreenshot: false,
      captureAuthority: false,
    });
    assert.equal(read.ok, true, JSON.stringify(read.error));
    assert.equal(read.data?.method, "perception");
    const perception = read.data?.data;
    const source = perception?.observation;
    const line = perception?.ocr?.lines.find(
      (item) => item.text === "Sentinel",
    );
    assert.ok(
      source?.observationId && source.truncated === false && line?.id,
      "real OCR must find the fixture's Sentinel button",
    );
    const ack = await call({
      method: "observation_published",
      observationId: source.observationId,
    });
    assert.equal(ack.ok, true, JSON.stringify(ack.error));
    request = wire.call(
      session,
      {
        method: "native_batch",
        app: String(pid),
        observationId: source.observationId,
        steps: [{ type: "click", textId: line.id }],
        finalCapture: false,
      },
      20_000,
    );
    pending = request.reply.then(
      (reply) => {
        settled = true;
        return reply as unknown as Raw;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      },
    );
    void pending.catch(() => {});
    const result = await pending;
    evidence.result = result;
    assert.equal(result.ok, true, JSON.stringify(result.error));
    const batch = result.data?.data;
    assert.equal(batch?.status, "completed", JSON.stringify(batch?.error));
    assert.equal(batch?.steps?.[0]?.status, "dispatched");
    assert.equal(batch?.steps?.[0]?.dispatched, true);
    const observed = await eventually(
      readState,
      (state) => state.sentinel === before.sentinel + 1,
      "one independently recorded Sentinel action",
      5_000,
    );
    await Bun.sleep(300);
    const after = await readState();
    assert.equal(after.sentinel, before.sentinel + 1);
    assert.equal(
      after.events
        .slice(before.events.length)
        .filter((event) => event.name === "sentinel_pressed").length,
      1,
    );
    Object.assign(evidence, {
      before,
      ack,
      observed,
      after,
      outcome: "passed",
    });
  } catch (error) {
    failure = error;
    failed = true;
    evidence.failure = String(error);
    evidence.outcome = "failed";
  } finally {
    const cleanup: Record<string, unknown> = {};
    const issues: string[] = [];
    if (request && !settled) {
      try {
        await wire.cancel(request.id);
        cleanup.cancel = "sent";
      } catch (error) {
        cleanup.cancel = String(error);
        issues.push("cancel failed");
      }
    }
    if (pending)
      await Promise.race([pending.catch(() => undefined), Bun.sleep(5_000)]);
    cleanup.pendingSettled = !pending || settled;
    if (pending && !settled) issues.push("batch request did not settle");
    try {
      const reply = await call({ method: "session_disconnected" });
      cleanup.session = reply;
      if (!reply.ok) issues.push("session disconnect failed");
    } catch (error) {
      cleanup.session = String(error);
      issues.push("session disconnect failed");
    }
    evidence.cleanup = cleanup;
    evidence.finalFixture = await readState().catch(() => undefined);
    if (issues.length) {
      evidence.outcome = "failed";
      evidence.cleanupFailures = issues;
    }
    if (issues.length)
      cleanupFailure = new Error(
        `batch visual success cleanup incomplete: ${issues.join(", ")}`,
      );
    try {
      await writeFile(
        resolve(dir, "batch-visual-source-success.json"),
        JSON.stringify(evidence, null, 2),
        { mode: 0o600 },
      );
    } catch (error) {
      artifactFailure = error;
      artifactFailed = true;
    }
  }
  const failures: unknown[] = [];
  if (failed) failures.push(failure);
  if (cleanupFailure) failures.push(cleanupFailure);
  if (artifactFailed) failures.push(artifactFailure);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "batch visual success checks failed");
  return evidence;
}
