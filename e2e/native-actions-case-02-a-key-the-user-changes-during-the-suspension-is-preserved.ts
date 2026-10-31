import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
export async function scenario2(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  until: typeof import("./native-actions.js").until;
  domainState: typeof import("./native-actions.js").domainState;
  domain: typeof import("./native-actions.js").domain;
  userPrior: Record<string, unknown>;
}) {
  const {
    fixtureCommand,
    observe,
    call,
    until,
    domainState,
    domain,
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
  const restoration = (
    (reply.data?.substitutions ?? reply.error?.details?.substitutions) as
      | { restoration?: { keys?: Record<string, string> } }
      | undefined
  )?.restoration;
  assert.equal(after.NSAutomaticDashSubstitutionEnabled, 2);
  assert.equal(
    restoration?.keys?.NSAutomaticDashSubstitutionEnabled,
    "preserved_user_change",
  );
  assert.deepEqual(
    { ...after, NSAutomaticDashSubstitutionEnabled: true },
    userPrior,
  );
  execFileSync("defaults", [
    "write",
    domain,
    "NSAutomaticDashSubstitutionEnabled",
    "-bool",
    "true",
  ]);
  assert.deepEqual(domainState(), userPrior);
  return { restoration, reply: reply.ok ? "ok" : reply.error?.code };
}
