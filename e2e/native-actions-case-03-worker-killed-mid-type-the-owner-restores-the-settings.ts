import assert from "node:assert/strict";
import type { Reply } from "./native-actions.js";
export async function scenario3(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  workerPid: typeof import("./native-actions.js").workerPid;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  until: typeof import("./native-actions.js").until;
  domainState: typeof import("./native-actions.js").domainState;
  journals: typeof import("./native-actions.js").journals;
  killWorker: typeof import("./native-actions.js").killWorker;
  userPrior: Record<string, unknown>;
  nextWorker: typeof import("./native-actions.js").nextWorker;
  state: typeof import("./native-actions.js").state;
  calls: typeof import("./native-actions.js").calls;
}) {
  const {
    fixtureCommand,
    workerPid,
    observe,
    call,
    until,
    domainState,
    journals,
    killWorker,
    userPrior,
    nextWorker,
    state,
    calls,
  } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus follow");
  await fixtureCommand("stall 4000");
  const pid = await workerPid();
  const o = await observe();
  const pending = call("macos_type_text", {
    observationId: o.observationId,
    text: "killed",
    disableSubstitutions: true,
  }).catch((error) => ({ ok: false, error: { code: String(error) } }));
  let killed = false;
  let recoveryAttempted = false;
  try {
    await until(
      async () => domainState(),
      (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
      "suspension visible",
    );
    const suspended = domainState();
    const journal = journals();
    assert.equal(journal.length, 1, "guard journal exists before worker death");
    const killedAt = Date.now();
    killWorker(pid);
    killed = true;
    const restored = await until(
      async () => domainState(),
      (d) => JSON.stringify(d) === JSON.stringify(userPrior),
      "restored by the surviving owner after the worker was killed",
      5000,
    );
    const restoredMs = Date.now() - killedAt;
    await until(
      async () => journals(),
      (j) => j.length === 0,
      "journal removed",
    );
    const reply = (await pending) as Reply;
    assert.equal(reply.ok, false, "a killed worker must not report success");
    // Wait for the fixture's original stalled handler to finish; no input is replayed.
    await fixtureCommand("noop");
    const beforeRecovery = await state();
    recoveryAttempted = true;
    const newPid = await nextWorker(pid);
    assert.notEqual(newPid, pid);
    await observe();
    const afterRecovery = await state();
    assert.equal(
      afterRecovery.follow,
      beforeRecovery.follow,
      "recovery sends no text",
    );
    assert.equal(
      calls.filter(
        (entry) =>
          entry.name === "macos_type_text" &&
          (entry.args as { observationId?: string })?.observationId ===
            o.observationId,
      ).length,
      1,
      "the interrupted mutation was issued exactly once",
    );
    return {
      suspended,
      journal,
      restored,
      restoredMs,
      reply: reply.error,
      newPid,
      fixtureBeforeRecovery: beforeRecovery.follow,
      fixtureAfterRecovery: afterRecovery.follow,
    };
  } finally {
    // If the case fails after killing the worker, explicitly recover once so later cases do
    // not turn into transport-error cascades. A failed launch is never blindly repeated.
    await pending.catch(() => undefined);
    if (killed && !recoveryAttempted) await nextWorker(pid);
  }
}
