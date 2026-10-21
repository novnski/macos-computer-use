// Only bounded static labels and numeric progress may enter a failure diagnostic.
import type { TypeResult } from "./rust-type-text-d2-core.js";

const routes = new Set([
  "accessibility",
  "value",
  "keys",
  "keys_lines",
  "keys_fields",
]);
const verifications = new Set(["exact", "unconfirmed"]);
const reasons = new Set([
  "text_readback_unconfirmed",
  "control_effect_unconfirmed",
  "focus_unconfirmed",
  "focus_not_moved",
  "text_keys_require_foreground",
  "secure_field",
  "replace_selection_unconfirmed",
  "text_write_outcome_unknown",
  "type_text_outcome_unknown",
]);
const label = (value: unknown, allowed: Set<string>) =>
  typeof value === "string" && allowed.has(value) ? value : null;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

export function safeTypeMetadata(result: TypeResult) {
  const typing = result.typing;
  return {
    route: label(typing?.route, routes),
    verified: typeof typing?.verified === "boolean" ? typing.verified : null,
    verification: label(typing?.verification, verifications),
    postReadError: label(result.postReadError, reasons),
    totalUtf16Units: count(typing?.totalUtf16Units),
    postedUtf16Units: count(typing?.postedUtf16Units),
    confirmedUtf16Units: count(typing?.confirmedUtf16Units),
    segmentsPosted: count(typing?.segmentsPosted),
    controlKeysPosted: count(typing?.controlKeysPosted),
    focusTransitions: count(typing?.focusTransitions),
  };
}
