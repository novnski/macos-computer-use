// C4 set-value obligations against e2e/RustAXValueFixture.swift, through the real engine socket.
// Failure inventory: docs/features/rust-ax-primitives-failures.md, "C4 set-value obligations".
// The fixture counts every AX value setter call it receives, so each count is independent of the
// engine's reply. A Stop is applied while the engine is held inside a pre-dispatch target read;
// the operator file's removal is the receipt that the engine applied it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type axHarness,
  type Observation,
  refusal,
  success,
  until,
} from "./rust-ax-primitives-harness.js";

type Harness = Awaited<ReturnType<typeof axHarness>>;
type ValueState = {
  pid: number;
  value: string;
  setterCalls: number;
  settableQueries: number;
  armed: boolean;
  pauses: {
    entered: boolean;
    read: string;
    releasedBy: string | null;
    heldMs?: number;
  }[];
};

export async function setValueObligations(h: Harness, session: string) {
  const fixture = h.value;
  const read = async () => (await fixture.read()) as unknown as ValueState;
  const records: Record<string, unknown>[] = [];
  const field = (observation: Observation) => {
    const row = observation.elements.find(
      (r) => r.role === "AXTextField" && r.description === "Counted field",
    );
    assert.ok(row, "the counted field is observable");
    return row;
  };
  const setValue = (observation: Observation, text: string) =>
    h.wire({
      method: "set_value",
      observationId: observation.observationId,
      elementId: field(observation).id,
      text,
    });
  // A setter call that arrives after the reply would hide behind an immediate read.
  async function settled(expected: number, label: string) {
    await until(read, (state) => state.setterCalls === expected, label);
    await Bun.sleep(500);
    const state = await read();
    assert.equal(
      state.setterCalls,
      expected,
      `${label}: nothing arrived later`,
    );
    return state;
  }
  async function operator(command: Record<string, unknown>) {
    await writeFile(h.operator, JSON.stringify(command));
    await until(
      async () => !existsSync(h.operator),
      Boolean,
      `engine applied ${command.action}`,
    );
  }

  // One set-value sends exactly one AX setter call.
  const start = await read();
  const look = await h.observe(fixture.pid);
  const sent = success<{ dispatched: boolean; action: string }>(
    await setValue(look, "c4-one").reply,
  );
  assert.equal(sent.dispatched, true);
  assert.equal(sent.action, "AXSetValue");
  const one = await settled(
    start.setterCalls + 1,
    "one set-value sends one setter call",
  );
  assert.equal(one.value, "c4-one");
  records.push({ case: "one-set", before: start, after: one });

  // A refused set-value sends none.
  refusal(await setValue(look, "c4-reused").reply, "stale_observation");
  const reused = await settled(
    one.setterCalls,
    "a spent observation sends no setter call",
  );
  assert.equal(reused.value, "c4-one");
  records.push({ case: "refused-reuse", after: reused });

  // A Stop applied while set-value validates its target always wins.
  const stops = [
    {
      name: "per-app Stop",
      command: {
        action: "stop_target",
        key: fixture.bundle,
        name: "Rust AX Value Fixture",
      },
      code: "app_stopped_by_user",
      clear: async () => {
        const ended = await h.wire({
          method: "turn_ended",
          session_id: session,
        }).reply;
        assert.equal(ended.ok, true, JSON.stringify(ended));
      },
    },
    {
      name: "Stop all",
      command: { action: "stop_all" },
      code: "operator_paused",
      clear: () => operator({ action: "resume" }),
    },
  ];
  for (const stop of stops) {
    const before = await read();
    const held = await h.observe(fixture.pid);
    await fixture.command("arm-pause");
    const pending = setValue(held, `c4-${stop.code}`);
    await until(
      read,
      (state) => state.pauses.length > before.pauses.length,
      `${stop.name}: set-value is held in a pre-dispatch target read`,
    );
    await operator(stop.command);
    await writeFile(`${fixture.state}.release`, "release");
    const reply = await pending.reply;
    const pause = (await read()).pauses.at(-1);
    assert.equal(
      pause?.releasedBy,
      "test",
      `${stop.name}: the Stop receipt arrived while set-value was held (${JSON.stringify(pause)})`,
    );
    refusal(reply, stop.code);
    assert.equal(reply.error?.outcome, "refused", JSON.stringify(reply));
    const stopped = await settled(
      before.setterCalls,
      `${stop.name}: nothing was sent`,
    );
    assert.equal(stopped.value, before.value);
    await stop.clear();
    // The refusal left the authority unspent, so the same look now sets the value exactly once.
    success(await setValue(held, `c4-after-${stop.code}`).reply);
    const after = await settled(
      before.setterCalls + 1,
      `${stop.name}: the unspent look sends exactly one setter call`,
    );
    assert.equal(after.value, `c4-after-${stop.code}`);
    records.push({
      case: stop.name,
      before,
      pause,
      reply,
      stopped,
      after,
    });
  }
  await writeFile(
    resolve(h.privateDir, "set-value-c4.json"),
    JSON.stringify(records, null, 2),
  );
}
