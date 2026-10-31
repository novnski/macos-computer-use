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
  await until(
    async () => domainState(),
    (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
    "suspension visible",
  );
  const suspended = domainState();
  const journal = journals();
  const killedAt = Date.now();
  killWorker(pid);
  const restored = await until(
    async () => domainState(),
    (d) => JSON.stringify(d) === JSON.stringify(userPrior),
    "restored after the worker was killed",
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
  const newPid = await nextWorker(pid);
  assert.notEqual(newPid, pid);
  return {
    suspended,
    journal,
    restored,
    restoredMs,
    reply: reply.error,
    newPid,
  };
}
