// Shared VM-only typed-text assertions. Public callers keep submitted text in private fixture state.
import { isDeepStrictEqual } from "node:util";
import type { Client } from "@modelcontextprotocol/client";
import type { FrontmostApp } from "./focus-guard.js";
import { rustObservation } from "./rust-observation-result.js";

export type ToolReply = Awaited<ReturnType<Client["callTool"]>>;
export type Element = {
  id: string;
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
    lastSource?: string;
    generation?: number;
    requiresRequery?: boolean;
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
  keyRoute?: { route: "background_event" | "foreground_session" };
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

export function requireSuccess(reply: ToolReply, label: string): TypeResult {
  requireTrue(reply.isError !== true, `${label}: type-text refused`);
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
  "invalid_input stale_observation element_changed secure_field focus_not_moved focus_unconfirmed type_text_outcome_unknown app_terminated user_interaction_active cancelled_after_dispatch request_timeout foreground_blocked_by_policy unsupported_value_target application_not_found would_replace_content".split(
    " ",
  ),
);
const safeLabel = (value: unknown, allowed: Set<string>) =>
  typeof value === "string" && allowed.has(value) ? value : "[other]";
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
    `expected ${code}/${outcome ?? "any"}, got ${safeLabel(actualCode, safeCodes)}/${safeLabel(actualOutcome, new Set(["refused", "unknown", "error", "cancelled", "timeout"]))}`,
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
