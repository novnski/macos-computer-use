import type { steps as allSteps, call as callTool } from "./run.js";

// A refused read sent nothing, so reading again is not a replay. Each attempt stays in the steps.
const WAIT_CODES = new Set([
  "user_interaction_active",
  "user_intervention_requires_observation",
]);
const WAIT_BUDGET_MS = 5_000;

type Refusal = {
  error?: { code?: string; details?: { quietRemainingMs?: number } };
};

/**
 * Direct mode activated nothing, so there is nothing to hand back, and activating here could only
 * hide a focus steal from the check that follows. The default policy is `never`, where the tool
 * must read the app completely and then refuse without activating (docs/features/tool-loop.md).
 */
export async function expectActivationRefused(
  call: typeof callTool,
  steps: typeof allSteps,
  app: string,
) {
  const policy = (await call("macos_permissions")).data.foregroundPolicy as
    | { mode?: string }
    | undefined;
  if (policy?.mode !== "never") return { skipped: policy?.mode ?? "unknown" };
  const started = Date.now();
  const unsettled: { code: string; quietRemainingMs: number }[] = [];
  for (;;) {
    try {
      await call("macos_activate_app", { app }, "foreground_blocked_by_policy");
      return { unsettled, waitedMs: Date.now() - started };
    } catch (failure) {
      const refusal = steps.at(-1)?.result as Refusal | undefined;
      const code = refusal?.error?.code;
      if (
        !code ||
        !WAIT_CODES.has(code) ||
        Date.now() - started >= WAIT_BUDGET_MS
      )
        throw failure;
      const quietRemainingMs = refusal?.error?.details?.quietRemainingMs ?? 0;
      unsettled.push({ code, quietRemainingMs });
      await Bun.sleep(quietRemainingMs + 50);
    }
  }
}
