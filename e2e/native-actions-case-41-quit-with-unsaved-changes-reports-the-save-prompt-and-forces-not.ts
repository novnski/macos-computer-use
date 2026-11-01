import assert from "node:assert/strict";
import type { BackgroundApp } from "./focus-guard.js";
export async function scenario41(suiteContext: {
  quitInstance: (which: "quit-clean" | "quit-dirty") => Promise<BackgroundApp>;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { quitInstance, refused, state } = suiteContext;

  const instance = await quitInstance("quit-dirty");
  const error = await refused(
    "macos_quit_app",
    { app: String(instance.pid), timeoutMs: 4000 },
    "quit_blocked",
  );
  assert.equal(error?.details?.outcome, "unknown");
  assert.equal(error?.details?.replay, false);
  assert.ok(
    error?.details?.dispatched === true || error?.details?.dispatched === null,
  );
  const blockers = error?.details?.blockers as {
    kind: string;
    buttons?: string[];
  }[];
  assert.ok(
    blockers.some((item) => (item.buttons ?? []).includes("Don't Save")),
    JSON.stringify(blockers),
  );
  process.kill(instance.pid, 0);
  const s = await state("quit-dirty");
  assert.equal(s.alertShown, true);
  assert.equal(
    s.events.some((event) => event.kind === "save_prompt_answer"),
    false,
  );
  return {
    blockers,
    elapsedMs: error?.details?.elapsedMs,
    frontmostChanged: error?.details?.frontmostChanged,
  };
}
