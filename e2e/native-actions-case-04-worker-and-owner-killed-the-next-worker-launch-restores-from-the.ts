import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
export async function scenario4(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  workerPid: typeof import("./native-actions.js").workerPid;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  until: typeof import("./native-actions.js").until;
  domainState: typeof import("./native-actions.js").domainState;
  journals: typeof import("./native-actions.js").journals;
  domain: typeof import("./native-actions.js").domain;
  killWorker: typeof import("./native-actions.js").killWorker;
  nextWorker: typeof import("./native-actions.js").nextWorker;
  stopAfterRecoveryFailure: typeof import("./native-actions.js").stopAfterRecoveryFailure;
  workerApp: typeof import("./native-actions.js").workerApp;
  state: typeof import("./native-actions.js").state;
  calls: typeof import("./native-actions.js").calls;
  userPrior: Record<string, unknown>;
}) {
  const {
    fixtureCommand,
    workerPid,
    observe,
    call,
    until,
    domainState,
    journals,
    domain,
    killWorker,
    nextWorker,
    stopAfterRecoveryFailure,
    workerApp,
    state,
    calls,
    userPrior,
  } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus follow");
  await fixtureCommand("stall 4000");
  const pid = await workerPid();
  const o = await observe();
  const pending = call("macos_type_text", {
    observationId: o.observationId,
    text: "both",
    disableSubstitutions: true,
  }).catch((error) => ({ ok: false, error: { code: String(error) } }));
  let ownerKilled = false;
  let workerKilled = false;
  let recoveryAttempted = false;
  try {
    await until(
      async () => domainState(),
      (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
      "suspension visible",
    );
    const [name] = await until(
      async () => journals(),
      (j) => j.length === 1,
      "journal",
    );
    const owner = Number(name.slice(domain.length + 1).replace(/\.json$/, ""));
    assert.ok(
      Number.isSafeInteger(owner) && owner > 1,
      "journal names an owner PID",
    );
    const ownerCommand = execFileSync(
      "ps",
      ["-p", String(owner), "-o", "command="],
      {
        encoding: "utf8",
      },
    );
    assert.ok(
      ownerCommand.includes("--substitution-guard") ||
        ownerCommand.includes(
          `${workerApp}/Contents/MacOS/mcu-substitution-guard`,
        ),
      ownerCommand,
    );
    // Kill only the validated fixture owner, then the staged worker while the insert is held.
    process.kill(owner, "SIGKILL");
    ownerKilled = true;
    killWorker(pid);
    workerKilled = true;
    await Bun.sleep(500);
    const stranded = domainState();
    assert.equal(stranded.NSAutomaticQuoteSubstitutionEnabled, false);
    assert.equal(journals().length, 1);
    const reply = await pending;
    assert.equal(
      reply.ok,
      false,
      "the interrupted mutation must not report success",
    );
    await fixtureCommand("noop");
    const beforeRecovery = await state();
    recoveryAttempted = true;
    const newPid = await nextWorker(pid);
    const restored = await until(
      async () => domainState(),
      (d) => JSON.stringify(d) === JSON.stringify(userPrior),
      "restored by the next worker launch",
    );
    assert.notEqual(newPid, pid);
    assert.equal(journals().length, 0);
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
      owner,
      stranded,
      restored,
      newPid,
      reply: reply.error,
      fixtureBeforeRecovery: beforeRecovery.follow,
      fixtureAfterRecovery: afterRecovery.follow,
    };
  } finally {
    await pending.catch(() => undefined);
    if (ownerKilled && !workerKilled)
      stopAfterRecoveryFailure(
        "guard was killed but worker termination was not confirmed",
      );
    if (workerKilled && !recoveryAttempted) await nextWorker(pid);
  }
}
