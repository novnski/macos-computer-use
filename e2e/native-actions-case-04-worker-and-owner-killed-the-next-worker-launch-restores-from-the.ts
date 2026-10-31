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
  const ownerCommand = execFileSync(
    "ps",
    ["-p", String(owner), "-o", "command="],
    {
      encoding: "utf8",
    },
  );
  assert.ok(ownerCommand.includes("--substitution-guard"), ownerCommand);
  // The owner first (it cannot restore after SIGKILL), then the worker, still blocked in
  // the stalled insert, before it can react.
  process.kill(owner, "SIGKILL");
  killWorker(pid);
  await Bun.sleep(500);
  const stranded = domainState();
  assert.equal(stranded.NSAutomaticQuoteSubstitutionEnabled, false);
  assert.equal(journals().length, 1);
  await pending;
  // Any request starts a new worker, which recovers abandoned journals at launch.
  const newPid = await nextWorker(pid);
  const restored = await until(
    async () => domainState(),
    (d) => JSON.stringify(d) === JSON.stringify(userPrior),
    "restored by the next worker launch",
  );
  assert.equal(journals().length, 0);
  return { owner, stranded, restored, newPid };
}
