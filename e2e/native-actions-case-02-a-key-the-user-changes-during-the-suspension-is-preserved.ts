import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
export async function scenario2(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  until: typeof import("./native-actions.js").until;
  domainState: typeof import("./native-actions.js").domainState;
  domain: typeof import("./native-actions.js").domain;
  writeFixturePreferences: typeof import("./native-actions.js").writeFixturePreferences;
  journals: typeof import("./native-actions.js").journals;
  userPrior: Record<string, unknown>;
}) {
  const {
    fixtureCommand,
    observe,
    call,
    until,
    domainState,
    domain,
    writeFixturePreferences,
    journals,
    userPrior,
  } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus follow");
  await fixtureCommand("stall 2500");
  const o = await observe();
  const pending = call("macos_type_text", {
    observationId: o.observationId,
    text: "abc",
    disableSubstitutions: true,
  });
  try {
    await until(
      async () => domainState(),
      (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
      "suspension visible",
    );
    execFileSync("defaults", [
      "write",
      domain,
      "NSAutomaticDashSubstitutionEnabled",
      "-int",
      "2",
    ]);
    const reply = await pending;
    const after = domainState();
    const report = (reply.data?.substitutions ??
      reply.error?.details?.substitutions) as
      | {
          restoration?: string | { keys?: Record<string, string> };
          keys?: Record<string, string>;
        }
      | undefined;
    // Rust reports the per-key outcomes beside restoration; the legacy worker nests them.
    const keys =
      typeof report?.restoration === "object"
        ? report.restoration.keys
        : report?.keys;
    assert.equal(after.NSAutomaticDashSubstitutionEnabled, 2);
    assert.equal(
      keys?.NSAutomaticDashSubstitutionEnabled,
      "preserved_user_change",
    );
    assert.deepEqual(
      { ...after, NSAutomaticDashSubstitutionEnabled: true },
      userPrior,
    );
    assert.equal(
      journals().length,
      0,
      "completed suspension removes its journal",
    );
    return { restoration: report, reply: reply.ok ? "ok" : reply.error?.code };
  } finally {
    // A failed assertion must not leave this fixture's mutation as the next case's prior.
    await pending.catch(() => undefined);
    execFileSync("defaults", [
      "write",
      domain,
      "NSAutomaticDashSubstitutionEnabled",
      "-bool",
      "true",
    ]);
    const cleanup = domainState();
    try {
      assert.deepEqual(cleanup, userPrior);
    } finally {
      // This is an isolated fixture domain; keep later crash cases independent even on failure.
      if (JSON.stringify(cleanup) !== JSON.stringify(userPrior))
        writeFixturePreferences();
    }
  }
}
