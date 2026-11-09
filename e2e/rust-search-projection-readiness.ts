// Fixture precondition only. The query's expected result still comes from a full observation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SearchRow } from "./rust-search-projection-oracle.js";

export type OracleReadiness = {
  elapsedMs: number;
  rows: number;
  sha256: string;
  identicalReads: number;
};

export async function stableSearchOracle<
  T extends { elements?: SearchRow[]; truncated: boolean },
>(observe: () => Promise<T>, trace: OracleReadiness[]): Promise<T> {
  const started = performance.now();
  const deadline = started + 10_000;
  let previous = "";
  let unchangedSince = started;
  let identicalReads = 0;
  while (performance.now() < deadline) {
    const observation = await observe();
    assert.equal(observation.truncated, false, "dense oracle must be complete");
    assert.ok(observation.elements, "dense oracle must contain rows");
    const signature = JSON.stringify(observation.elements);
    const now = performance.now();
    if (signature !== previous) {
      previous = signature;
      unchangedSince = now;
      identicalReads = 1;
    } else {
      identicalReads += 1;
    }
    trace.push({
      elapsedMs: Math.round(now - started),
      rows: observation.elements.length,
      sha256: createHash("sha256").update(signature).digest("hex"),
      identicalReads,
    });
    if (identicalReads >= 3 && now - unchangedSince >= 300) return observation;
    await Bun.sleep(100);
  }
  throw new Error(
    "dense fixture AX tree did not settle: " + JSON.stringify(trace),
  );
}
