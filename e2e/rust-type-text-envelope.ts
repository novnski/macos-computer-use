import { isDeepStrictEqual } from "node:util";

// Only static codes can enter a failure message. Never stringify the raw MCP response.
const codes = new Set(
  `invalid_input stale_observation element_not_observed element_changed element_identity_unavailable element_disabled action_preparation_failed secure_field no_focused_element unsupported_value_target would_replace_content replace_unsupported text_route_unavailable text_keys_require_foreground unsupported_text_character invalid_text_range application_not_found application_discovery_failed accessibility_not_allowed accessibility_read_failed accessibility_action_outcome_unknown type_text_outcome_unknown app_terminated app_unresponsive user_interaction_active user_intervention_requires_observation intervention_monitor_unavailable successor_interrupted cancelled cancelled_after_dispatch request_timeout operator_paused app_stopped_by_user consent_denied security_dialog_protected worker_ui_protected type_text_failed`.split(
    " ",
  ),
);
const outcomes = new Set(
  "success refused cancelled timeout crash error unknown abandoned".split(" "),
);
const staticLabel = (value: unknown, allowed: Set<string>) =>
  typeof value === "string" && allowed.has(value) ? value : null;

export function assertStructuredError(
  raw: unknown,
  expected: { ok: false; code: string; outcome: string },
) {
  if (isDeepStrictEqual(raw, expected)) return;
  const value =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const safeActual = {
    ok: typeof value.ok === "boolean" ? value.ok : null,
    code: staticLabel(value.code, codes),
    outcome: staticLabel(value.outcome, outcomes),
  };
  throw new Error(
    `wrong structured ${expected.code} refusal: ${JSON.stringify(safeActual)}`,
  );
}
