import assert from "node:assert/strict";
import {
  count,
  type Envelope,
  type mark,
} from "./batch-late-activity-support.js";
import type { FixtureState, Json } from "./batch-support.js";

type Trace = ReturnType<typeof mark>;
type Context = {
  action: (title: string, summary: string, trace: Trace) => Promise<Envelope>;
  pub: (
    name: string,
    args: Record<string, unknown>,
    trace?: Trace,
    signal?: AbortSignal,
  ) => Promise<Envelope>;
  observe: () => Promise<Json>;
  readState: () => Promise<FixtureState>;
  waitRow: (
    identity: (row: Json) => boolean,
    expected: (row: Json) => boolean,
  ) => Promise<Json>;
  countAfter: (name: string, prior: number) => Promise<FixtureState>;
  trace: Trace;
};
export async function verifyKnownOutcomes(ctx: Context): Promise<Json> {
  const { action, pub, observe, readState, waitRow, countAfter, trace } = ctx;
  const prior = count(await readState(), "noop");
  const known = await action("No-op", "Known Activity success", trace);
  assert.equal(known.ok, true, JSON.stringify(known.error));
  const after = await countAfter("noop", prior);
  const knownRow = await waitRow(
    (row) => row.summary === "Known Activity success",
    (row) => row.outcome === "success",
  );
  const observation = await observe();
  const beforeRefusal = await readState();
  const refused = await pub("macos_click", {
    observationId: observation.observationId,
    elementId: "r999999999",
    summary: "Known Activity refusal",
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error?.code, "element_not_observed");
  const refusedRow = await waitRow(
    (row) => row.summary === "Known Activity refusal",
    (row) => row.outcome === "error" && row.delivery === "not_delivered",
  );
  const afterRefusal = await readState();
  assert.equal(
    count(afterRefusal, "slow_pressed"),
    count(beforeRefusal, "slow_pressed"),
  );
  assert.equal(count(afterRefusal, "noop"), count(beforeRefusal, "noop"));
  assert.equal(afterRefusal.count, beforeRefusal.count);
  return {
    knownRow,
    refusedRow,
    trial: { before: prior, after: count(after, "noop") },
  };
}
