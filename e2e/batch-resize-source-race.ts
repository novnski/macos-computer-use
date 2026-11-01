// VM-only real engine race: no input is replayed, and the competing look must survive.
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
      observationId?: string | null;
      truncated?: boolean;
      elements?: { id: string; role?: string; title?: string }[];
      status?: string;
      error?: { code?: string; outcome?: string };
      steps?: { status?: string; dispatched?: boolean }[];
    };
  };
  error?: { code?: string; outcome?: string };
};

export async function batchResizeSourceRace(context: {
  engineSocket: string;
  pid: number;
  dir: string;
  command: (value: string) => Promise<unknown>;
  readState: () => Promise<State>;
}) {
  const { engineSocket, pid, dir, command, readState } = context;
  const session = `batch-resize-race-${randomUUID()}`;
  const wire = engineWire(engineSocket);
  const evidence: Record<string, unknown> = {
    session,
    scope:
      "real batch admitted and AX role callback held; exact internal source-check stage is inferred from the current code",
  };
  let request: ReturnType<typeof wire.call> | undefined;
  let pending: Promise<Raw> | undefined;
  let settled = false;
  let armed = false;
  const call = async (request: Record<string, unknown>) =>
    (await wire.call(session, request).reply) as unknown as Raw;
  const countInput = (state: State, from: number) =>
    state.events
      .slice(from)
      .filter(
        (event) =>
          event.name === "target_pressed" ||
          event.name === "target_clicked" ||
          event.name === "sentinel_pressed",
      ).length;
  const observe = async () => {
    const reply = await call({
      method: "observe",
      target: { kind: "pid", pid },
      limit: 500,
      maxDepth: 30,
      includeBlockers: false,
      requestWebAccessibility: false,
    });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    assert.equal(reply.data?.method, "observe");
    const observation = reply.data?.data;
    assert.ok(observation?.observationId && observation.truncated === false);
    return observation;
  };
  try {
    const enrollment = await call({ method: "session_connected" });
    assert.equal(enrollment.ok, true, JSON.stringify(enrollment.error));
    await command("reset");
    const before = await readState();
    const original = await observe();
    const target = original.elements?.find(
      (row) => row.role === "AXButton" && row.title === "Resize target",
    );
    const sentinel = original.elements?.find(
      (row) => row.role === "AXButton" && row.title === "Sentinel",
    );
    assert.ok(target?.id && sentinel?.id);
    assert.equal(
      (
        await call({
          method: "observation_published",
          observationId: original.observationId,
        })
      ).ok,
      true,
    );
    await command("widen");
    await command("arm-read");
    const armedState = await readState();
    assert.equal(
      armedState.events
        .slice(before.events.length)
        .some((event) => event.name === "role_gate_entered"),
      false,
      "the fixture gate must not fire before the batch request",
    );
    armed = true;
    request = wire.call(
      session,
      {
        method: "native_batch",
        app: String(pid),
        observationId: original.observationId,
        steps: [
          { type: "click", elementId: target.id },
          { type: "click", elementId: sentinel.id },
        ],
        finalCapture: false,
      },
      15_000,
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
    const entered = await eventually(
      readState,
      (state) =>
        state.events
          .slice(armedState.events.length)
          .some((event) => event.name === "role_gate_entered"),
      "actual AX role read entered the fixture gate",
      5_000,
    );
    assert.equal(
      settled,
      false,
      "batch must still be waiting at the real AX gate",
    );
    const oldAck = await call({
      method: "observation_published",
      observationId: original.observationId,
    });
    assert.equal(
      oldAck.ok,
      false,
      "batch must have consumed the public source before the competing read",
    );
    assert.equal(oldAck.error?.code, "stale_observation");
    const competing = await observe();
    assert.notEqual(competing.observationId, original.observationId);
    const competingAck = await call({
      method: "observation_published",
      observationId: competing.observationId,
    });
    assert.equal(competingAck.ok, true, JSON.stringify(competingAck.error));
    assert.equal(
      settled,
      false,
      "competing look must finish before releasing the held batch read",
    );
    await command("release-read");
    armed = false;
    const result = await pending;
    evidence.result = result;
    assert.equal(result.ok, true, JSON.stringify(result.error));
    const batch = result.data?.data;
    assert.ok(batch);
    assert.equal(batch.status, "stopped");
    assert.equal(batch.error?.code, "stale_observation");
    assert.equal(batch.steps?.[0]?.dispatched, false);
    assert.equal(batch.steps?.[1]?.status, "not_executed");
    assert.equal(batch.observationId, null);
    const retainedAck = await call({
      method: "observation_published",
      observationId: competing.observationId,
    });
    assert.equal(
      retainedAck.ok,
      true,
      "failed implicit refresh must not retire the competing look",
    );
    const after = await readState();
    assert.equal(
      after.events
        .slice(entered.events.length)
        .some((event) => event.name === "role_gate_timed_out"),
      false,
    );
    assert.equal(
      countInput(after, before.events.length),
      0,
      "no target or sentinel input",
    );
    assert.equal(after.sentinel, before.sentinel);
    evidence.receipts = {
      oldAck,
      competingAck,
      retainedAck,
      before,
      entered,
      after,
    };
    evidence.outcome = "passed";
    return evidence;
  } catch (error) {
    evidence.outcome = "failed";
    evidence.failure = String(error);
    throw error;
  } finally {
    if (request && !settled) await wire.cancel(request.id).catch(() => {});
    if (armed) await command("release-read").catch(() => {});
    if (pending)
      await Promise.race([pending.catch(() => undefined), Bun.sleep(5_000)]);
    evidence.cleanup = await call({ method: "session_disconnected" }).catch(
      (error: unknown) => ({ error: String(error) }),
    );
    evidence.finalFixture = await readState().catch(() => undefined);
    await writeFile(
      resolve(dir, "batch-resize-source-race.json"),
      JSON.stringify(evidence, null, 2),
      { mode: 0o600 },
    );
  }
}
