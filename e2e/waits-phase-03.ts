// Ordered waits scenario phase 3; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { readState } from "./waits-support.js";

export async function phase3(suiteContext: {
  state: typeof import("./waits.js").state;
  outcome: typeof import("./waits.js").outcome;
  cases: typeof import("./waits.js").cases;
  only: typeof import("./waits.js").only;
}) {
  const { state, cases, only } = suiteContext;

  const fixture = await readState(state);
  assert.equal(fixture.active, false);
  suiteContext.outcome = cases.some((item) => item.status === "failed")
    ? "failed"
    : cases.some((item) => item.status === "blocked")
      ? "passed_with_blocked"
      : only
        ? "partial"
        : "passed";
}
