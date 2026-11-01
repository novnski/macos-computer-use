import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

type TerminalReturnSample = {
  value: string;
  terminator: "\n" | "\r\n" | "\r";
  label: "lf" | "crlf" | "cr";
};
export async function scenario9(
  suiteContext: {
    reset: typeof import("./batch.js").reset;
    observe: typeof import("./batch.js").observe;
    call: typeof import("./batch.js").call;
    ok: typeof import("./batch.js").ok;
    eventually: typeof import("./batch.js").eventually;
    readState: typeof import("./batch.js").readState;
    events: typeof import("./batch.js").events;
    dir: typeof import("./batch.js").dir;
  },
  sample: TerminalReturnSample = {
    value: "Grace Hopper",
    terminator: "\n",
    label: "lf",
  },
) {
  const { reset, observe, call, ok, eventually, readState, events, dir } =
    suiteContext;
  await reset();
  const startedAt = Date.now();
  const text = sample.value + sample.terminator;
  const evidence = `batch-return-${sample.label}-evidence.json`;
  let typed: Awaited<ReturnType<typeof call>> | undefined;
  try {
    const observation = await observe();
    typed = await call("macos_type_text", {
      observationId: observation.observationId,
      text,
    });
    // A passive fixture read resolves what happened; never send the text or Return again.
    const after = await eventually(
      readState,
      (value) => events(value, "name_submitted", startedAt).length >= 1,
      "Return reached the field",
    );
    assert.equal(events(after, "name_submitted", startedAt).length, 1);
    assert.equal(after.name, sample.value);
    assert.equal(
      events(after, "name_submitted", startedAt)[0].value,
      sample.value,
    );
    ok(typed, "type with a trailing Return");
    assert.equal(typed.data.submitted, "return", JSON.stringify(typed.data));
    assert.equal(typed.data.submissionVerified, false);
    assert.equal(typed.data.outcome, "unknown");
    assert.equal(typed.data.replay, false);
    assert.equal(typed.data.requiresObservation, true);
    assert.equal(typed.data.typing?.route, "keys_fields");
    assert.equal(typed.data.typing?.verified, false);
    assert.equal(typed.data.typing?.totalUtf16Units, text.length);
    assert.equal(typed.data.typing?.postedUtf16Units, text.length);
    assert.equal(typed.data.typing?.confirmedUtf16Units, sample.value.length);
    assert.equal(typed.data.typing?.controlKeysPosted, 1);
    assert.equal(typed.data.postReadError, "control_effect_unconfirmed");
    assert.match(
      String(typed.data.message),
      /posted.*unconfirmed.*do not replay/i,
    );
    return { result: typed.data, name: after.name, evidence };
  } finally {
    const state = await readState().catch(() => undefined);
    await writeFile(
      resolve(dir, evidence),
      JSON.stringify(
        {
          startedAt,
          sample,
          response: typed
            ? {
                ok: typed.ok,
                error: typed.error,
                submitted: typed.data.submitted,
                submissionVerified: typed.data.submissionVerified,
                outcome: typed.data.outcome,
                replay: typed.data.replay,
                requiresObservation: typed.data.requiresObservation,
                postReadError: typed.data.postReadError,
                typing: typed.data.typing,
              }
            : null,
          fixture: state
            ? {
                pid: state.pid,
                name: state.name,
                submissions: events(state, "name_submitted", startedAt),
              }
            : null,
        },
        null,
        2,
      ),
    );
  }
}
