// Shared VM-only typed-text assertions. Public callers keep submitted text in private fixture state.
import { isDeepStrictEqual } from "node:util";
import type { Client } from "@modelcontextprotocol/client";
import type { FrontmostApp } from "./focus-guard.js";
import { rustObservation } from "./rust-observation-result.js";

export type ToolReply = Awaited<ReturnType<Client["callTool"]>>;
export type Element = {
  id: string;
  parentId?: string;
  role?: string;
  title?: string;
  description?: string;
  value?: string;
  secure?: boolean;
  focused?: boolean;
  selectedTextRange?: { location: number; length: number } | null;
};
export type Observation = {
  observationId: string;
  app: { pid: number; active?: boolean; bundleId?: string };
  elements: Element[];
  intervention?: {
    available?: boolean;
    lastSource?: string;
    generation?: number;
    requiresRequery?: boolean;
    quietRemainingMs?: number;
  };
  webAccessibility?: { requestedOnce?: boolean; manualAccessibility?: string };
};
export type TypeResult = {
  action: string;
  dispatched: boolean;
  requiresObservation?: boolean;
  observationId?: string;
  elements?: Element[];
  effect?: { kind: string; settled?: boolean };
  postReadError?: string;
  typing?: {
    mode: string;
    route: string;
    verified: boolean;
    verification?: string;
    totalUtf16Units?: number;
    postedUtf16Units?: number;
    confirmedUtf16Units?: number;
    segmentsPosted?: number;
    controlKeysPosted?: number;
    focusTransitions?: number;
    replaced?: { previousLength: number };
  };
  keyRoute?: {
    route: "background_event" | "foreground_session";
    syntheticFocus?: boolean;
  };
  foregroundLease?: {
    targetPid?: number;
    previousPid?: number;
    activated?: boolean;
    restored?: boolean;
  };
};
export type D2Context = {
  root: string;
  artifact: string;
  privateDirectory: string;
  client: Client;
  userFront: FrontmostApp;
  check: (name: string, body: () => Promise<void>) => Promise<void>;
  operatorCommand: (value: Record<string, unknown>) => Promise<void>;
  operatorStatus: () => Promise<Record<string, unknown>>;
};

export function requireTrue(
  condition: unknown,
  label: string,
): asserts condition {
  if (!condition) throw new Error(label);
}
export const resultText = (reply: ToolReply) =>
  reply.content.find((item) => item.type === "text")?.text ?? "";
export async function eventually<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error(label);
}
export const element = (observation: Observation, name: string): Element => {
  const found = observation.elements.find(
    (item) => item.description === name || item.title === name,
  );
  requireTrue(found?.id, `missing observed ${name}`);
  return found;
};
export async function observe(
  client: Client,
  app: string,
  limit = 300,
  maxDepth = 12,
): Promise<Observation> {
  const reply = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app, limit, max_depth: maxDepth },
    },
    { timeout: 30_000 },
  );
  requireTrue(reply.isError !== true, "Rust D2 observation failed");
  return rustObservation<Observation>(reply);
}
const submittedTexts = new Set<string>();
export const submittedTextForPrivacy = () => [...submittedTexts];
export const callText = async (
  client: Client,
  observationId: string,
  text: string,
  options: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<ToolReply> => {
  submittedTexts.add(text);
  try {
    const reply = await client.callTool(
      {
        name: "mcu_rust_type_text",
        arguments: { observation_id: observationId, text, ...options },
      },
      { timeout: 30_000, signal },
    );
    requireTrue(
      reply.isError !== true ||
        text.length < 5 ||
        !resultText(reply).includes(text),
      "submitted text leaked to tool refusal",
    );
    return reply;
  } catch (error) {
    requireTrue(
      text.length < 5 || !String(error).includes(text),
      "submitted text leaked to MCP rejection",
    );
    throw error;
  }
};

type RefusalContext = { observation: Observation; target: Element };

function safeObservationStructure({ observation, target }: RefusalContext) {
  const elements = observation.elements;
  const byId = new Map(elements.map((element) => [element.id, element]));
  const windows = elements.filter((element) => element.role === "AXWindow");
  const ancestors = (element: Element) => {
    const chain: Element[] = [];
    const seen = new Set<string>([element.id]);
    let parentId = element.parentId;
    while (parentId && chain.length < 6 && !seen.has(parentId)) {
      const parent = byId.get(parentId);
      if (!parent) break;
      chain.push(parent);
      seen.add(parentId);
      parentId = parent.parentId;
    }
    return chain;
  };
  const windowOrdinal = (element?: Element) => {
    const window =
      element &&
      [element, ...ancestors(element)].find((row) => row.role === "AXWindow");
    return window
      ? safeIndex(windows.findIndex((row) => row.id === window.id))
      : null;
  };
  const focused = elements
    .map((element, position) => ({ element, position }))
    .filter(
      ({ element }) =>
        element.focused === true &&
        element.role !== "AXApplication" &&
        element.role !== "AXWindow",
    );
  const selected = focused[0]?.element;
  const targetWindow = windowOrdinal(target);
  const selectedWindow = windowOrdinal(selected);
  return {
    elementCount: Math.min(elements.length, 2_000),
    targetPosition: safeIndex(
      elements.findIndex((row) => row.id === target.id),
    ),
    focusedContentCount: Math.min(focused.length, 2_000),
    selectedSameAsTarget: selected ? selected.id === target.id : null,
    focusedContentRows: focused.slice(0, 5).map(({ element, position }) => ({
      position: safeIndex(position),
      role: safeLabel(element.role, safeRoles),
      sameAsTarget: element.id === target.id,
      windowOrdinal: windowOrdinal(element),
    })),
    targetAncestorRoles: ancestors(target).map((row) =>
      safeLabel(row.role, safeRoles),
    ),
    targetWindowOrdinal: targetWindow,
    selectedWindowOrdinal: selectedWindow,
    selectedSameWindowAsTarget:
      selectedWindow !== null && targetWindow !== null
        ? selectedWindow === targetWindow
        : null,
  };
}

function safeRefusalDiagnostic(reply: ToolReply, context?: RefusalContext) {
  const raw = reply.structuredContent as Record<string, unknown> | undefined;
  const intervention = context?.observation.intervention;
  const quiet = intervention?.quietRemainingMs;
  return {
    code: safeLabel(raw?.code, safeCodes),
    outcome: safeLabel(raw?.outcome, safeOutcomes),
    ...(context
      ? {
          appActive: safeBoolean(context.observation.app.active),
          targetRole: safeLabel(context.target.role, safeRoles),
          targetFocused: safeBoolean(context.target.focused),
          targetSecure: safeBoolean(context.target.secure),
          interventionAvailable: safeBoolean(intervention?.available),
          interventionRequiresRequery: safeBoolean(
            intervention?.requiresRequery,
          ),
          interventionSource: safeLabel(intervention?.lastSource, safeSources),
          quietRemainingMs:
            typeof quiet === "number" &&
            Number.isSafeInteger(quiet) &&
            quiet >= 0 &&
            quiet <= 10_000
              ? quiet
              : null,
          structure: safeObservationStructure(context),
        }
      : {}),
  };
}

export function requireSuccess(
  reply: ToolReply,
  label: string,
  context?: RefusalContext,
): TypeResult {
  if (reply.isError === true)
    throw new Error(
      `${label}: type-text refused: ${JSON.stringify(safeRefusalDiagnostic(reply, context))}`,
    );
  let result: TypeResult;
  try {
    result = JSON.parse(resultText(reply)) as TypeResult;
  } catch {
    throw new Error(`${label}: invalid JSON result`);
  }
  requireTrue(
    result.action.length > 0 && result.dispatched,
    `${label}: no dispatch`,
  );
  requireTrue(result.typing !== undefined, `${label}: no typing metadata`);
  requireTrue(
    isDeepStrictEqual(reply.structuredContent, result),
    `${label}: structured/text result mismatch`,
  );
  return result;
}

export function requireUnverified(result: TypeResult, label: string) {
  requireTrue(result.typing?.verified === false, `${label}: falsely verified`);
  requireTrue(
    result.requiresObservation === true,
    `${label}: fresh observation not required`,
  );
  requireTrue(
    !result.observationId && !result.elements,
    `${label}: successor authority escaped`,
  );
  requireTrue(
    result.effect === undefined,
    `${label}: effect claimed without confirmation`,
  );
  requireTrue(
    typeof result.postReadError === "string" && result.postReadError.length > 0,
    `${label}: missing static post-read reason`,
  );
  return result.typing;
}

const safeCodes = new Set(
  "invalid_input stale_observation element_not_observed element_changed element_identity_unavailable element_disabled action_preparation_failed secure_field no_focused_element focus_not_moved focus_unconfirmed foreground_blocked_by_policy unsupported_value_target would_replace_content replace_unsupported text_route_unavailable unsupported_text_character invalid_text_range application_not_found application_discovery_failed accessibility_not_allowed accessibility_read_failed accessibility_action_outcome_unknown type_text_outcome_unknown app_terminated app_unresponsive user_interaction_active user_intervention_requires_observation intervention_monitor_unavailable successor_interrupted cancelled cancelled_after_dispatch request_timeout operator_paused app_stopped_by_user consent_denied security_dialog_protected worker_ui_protected type_text_failed".split(
    " ",
  ),
);
const safeOutcomes = new Set([
  "refused",
  "unknown",
  "error",
  "cancelled",
  "timeout",
]);
const safeRoles = new Set([
  "AXApplication",
  "AXWindow",
  "AXGroup",
  "AXScrollArea",
  "AXLayoutArea",
  "AXHTMLContent",
  "AXTabGroup",
  "AXToolbar",
  "AXButton",
  "AXStaticText",
  "AXTextField",
  "AXTextArea",
  "AXTextEntryArea",
  "AXComboBox",
  "AXWebArea",
]);
const safeSources = new Set([
  "none",
  "external_process",
  "hardware_or_system",
  "monitor_gap",
]);
const safeLabel = (value: unknown, allowed: Set<string>) =>
  typeof value === "string" && allowed.has(value) ? value : "[other]";
const safeBoolean = (value: unknown) =>
  typeof value === "boolean" ? value : null;
const safeIndex = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value < 2_000 ? value : null;
export function requireRefusal(
  reply: ToolReply,
  code: string,
  outcome?: string,
): { code: string; outcome: string; typedUnits?: number; totalUnits?: number } {
  requireTrue(reply.isError === true, `expected ${code} refusal`);
  const raw = reply.structuredContent as Record<string, unknown> | undefined;
  const actualCode = raw?.code;
  const actualOutcome = raw?.outcome;
  requireTrue(
    raw?.ok === false &&
      actualCode === code &&
      (outcome === undefined || actualOutcome === outcome),
    `expected ${code}/${outcome ?? "any"}, got ${safeLabel(actualCode, safeCodes)}/${safeLabel(actualOutcome, safeOutcomes)}`,
  );
  const message = resultText(reply);
  requireTrue(message.includes(code), `${code}: missing safe narrative code`);
  if (actualOutcome === "unknown")
    requireTrue(
      message.includes("observe again") && message.includes("do not replay"),
      `${code}: missing no-replay guidance`,
    );
  return {
    code,
    outcome: String(actualOutcome),
    ...(typeof raw.typedUnits === "number"
      ? { typedUnits: raw.typedUnits }
      : {}),
    ...(typeof raw.totalUnits === "number"
      ? { totalUnits: raw.totalUnits }
      : {}),
  };
}
