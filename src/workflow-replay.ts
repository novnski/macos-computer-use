import { setTimeout as sleep } from "node:timers/promises";
import type { WaitCondition, WaitMatch } from "./waits.js";

/**
 * Model-free replay of compiled workflow steps (docs/features/workflows.md). Shared by
 * cua.workflows.run, the macos_workflow tool and teach-mode actions. Each step resolves its
 * target freshly, waits for it, acts once, checks its expectation, and the run stops at the
 * first divergence or uncertain outcome with a structured report. Nothing is ever retried after
 * input may have been sent.
 */
export type NativeCall = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type PathLevel = {
  role: string;
  subrole?: string;
  identifier?: string;
  name?: string;
  index?: number;
};
export type Target = {
  window?: { title: string };
  role?: string;
  subrole?: string;
  identifier?: string;
  name?: string;
  nameSource?: string;
  index?: number;
  path?: PathLevel[];
  /** Visible text for the OCR fallback (clicks only). */
  text?: string;
  /** Window-relative point, only for targets with nothing semantic under them. */
  point?: { x: number; y: number };
  fragile?: boolean;
  /** A stable element id from a current observation (teach actions only; never saved). */
  elementId?: string;
};
export type Cache = {
  strategy: string;
  windowTitle?: string;
  indexPath?: number[];
  role?: string;
  subrole?: string;
  identifier?: string;
  name?: string;
  size?: { width: number; height: number };
  text?: string;
  relativeCenter?: { x: number; y: number };
  validatedAt?: string;
};
export type Expectation = {
  conditions: WaitCondition[];
  /** What the acted element itself shows afterwards; checked on the freshly resolved element. */
  target?: { value?: string; title?: string };
  timeoutMs?: number;
};
export const stepKinds = [
  "click",
  "set_value",
  "type_text",
  "press_key",
  "paste",
  "secondary_action",
  "select_text",
  "scroll",
  "scroll_to",
  "menu",
  "drag",
  "wait",
  "launch",
  "activate",
  "window",
] as const;
export type StepKind = (typeof stepKinds)[number];
export type Step = {
  id: number;
  summary?: string;
  /** The recorded action's own user-facing summary, when the agent gave one. */
  label?: string;
  /** Extra act options kept from the recording (typing safeguards: mode, overwrite, disableSubstitutions). */
  options?: Record<string, unknown>;
  do: StepKind;
  app: string;
  target?: Target;
  /** Drag end. */
  to?: Target;
  /** Text for set_value, type_text, paste and select_text; may contain {{param}} templates. */
  value?: string;
  /** A secure-field value the replay never types: stop and hand over to the user. */
  secret?: boolean;
  param?: string;
  key?: string;
  action?: string;
  button?: string;
  count?: number;
  menuPath?: string[];
  scroll?: Record<string, unknown>;
  selection?: { prefix?: string; suffix?: string; selection?: string };
  conditions?: WaitCondition[];
  mode?: "any" | "all";
  window?: { operation: string; args?: Record<string, unknown> };
  launch?: Record<string, unknown>;
  expect?: Expectation | null;
  cache?: Cache;
  timeoutMs?: number;
};
export type StepRecord = {
  id: number;
  summary: string;
  do: StepKind;
  resolution?: {
    strategy: string;
    cache: "hit" | "stale" | "none";
    windowFallback?: boolean;
  };
  verified: boolean | null;
  /** The worker's effect kind for the step's action (changed, no_visible_change, unknown). */
  effect?: string;
  ms: number;
};
export type ReplayStatus =
  | "completed"
  | "diverged"
  | "uncertain"
  | "interrupted"
  | "needs_user"
  | "cancelled"
  | "invalid";
export type ReplayReport = {
  ok: boolean;
  workflow?: string;
  status: ReplayStatus;
  completedSteps: number;
  totalSteps: number;
  steps: StepRecord[];
  stoppedAt?: {
    id: number;
    index: number;
    summary: string;
    do: StepKind;
    target?: Target;
  };
  code?: string;
  message?: string;
  expected?: unknown;
  observed?: unknown;
  handoff?: string;
  unverifiedSteps: number[];
  cacheUpdates: { id: number; cache: Cache }[];
  durationMs: number;
};
export type ReplayOptions = {
  useCache?: boolean;
  /** Default wait for a target or an expectation, per step (ms). */
  stepTimeoutMs?: number;
  fromStep?: number;
  cancelled?: () => boolean;
  /** Activity-timeline line for the whole run; each action adds its step's summary. */
  summary?: string;
};

class Divergence extends Error {
  constructor(
    readonly status: ReplayStatus,
    readonly code: string,
    message: string,
    readonly expected?: unknown,
    readonly observed?: unknown,
  ) {
    super(message);
  }
}

/** Native errors arrive as NativeError (server process) or "code: message" text (cua service). */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && code) return code;
  const text = error instanceof Error ? error.message : String(error);
  return text.match(/^(?:Error: )?([a-z][a-z0-9_]+): /)?.[1] ?? "native_error";
}
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** Refused before anything was sent: a fresh resolution may try once more. */
const refusedBeforeInput = new Set([
  "stale_observation",
  "element_changed",
  "unknown_element",
]);
const uncertainCodes = new Set([
  "worker_timeout",
  "worker_disconnected",
  "server_closed",
  "worker_protocol_error",
  "native_error",
]);
/** The user acted: on the app, or from the menu bar. */
const interruptionCodes = new Set([
  "user_interaction_active",
  "user_intervention_requires_observation",
  "operator_paused",
  "app_stopped_by_user",
]);

const templatePattern = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
export function templateNames(value: unknown, found = new Set<string>()) {
  if (typeof value === "string")
    for (const match of value.matchAll(templatePattern)) found.add(match[1]);
  else if (Array.isArray(value))
    for (const item of value) templateNames(item, found);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) templateNames(item, found);
  return found;
}
/** Replaces {{param}} templates in every string of a JSON value. */
export function expand<T>(value: T, params: Record<string, string>): T {
  if (typeof value === "string")
    return value.replace(templatePattern, (_, name: string) => {
      if (!(name in params))
        throw new Divergence(
          "invalid",
          "parameter_missing",
          `Parameter ${name} has no value`,
        );
      return params[name];
    }) as T;
  if (Array.isArray(value))
    return value.map((item) => expand(item, params)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expand(item, params)]),
    ) as T;
  return value;
}

export function describeTarget(target?: Target): string {
  if (!target) return "";
  if (!target.role && target.text)
    return `text "${target.text}"${target.window?.title ? ` in "${target.window.title}"` : ""}`;
  const role = (target.role ?? "element")
    .replace(/^AX/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
  const name = target.name ? ` "${target.name}"` : "";
  const id = target.identifier ? ` (#${target.identifier})` : "";
  const text = !target.name && target.text ? ` text "${target.text}"` : "";
  const window = target.window?.title ? ` in "${target.window.title}"` : "";
  const point =
    target.point && target.fragile
      ? ` at (${Math.round(target.point.x)}, ${Math.round(target.point.y)}) in the window`
      : "";
  return `${role}${name}${id}${text}${point}${window}`.replace(/\s+/g, " ");
}

type Observation = {
  observationId: string;
  app: { pid: number; bundleId: string; name: string };
  elements: {
    elementId: string;
    role: string;
    title: string;
    value: string;
    description: string;
    bounds?: { x: number; y: number; width: number; height: number };
    focused?: boolean;
  }[];
  windows: {
    windowId: number;
    title: string;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
};
type Resolved = {
  observationId: string;
  elementId?: string;
  point?: { x: number; y: number };
  strategy: string;
  cache: "hit" | "stale" | "none";
  windowFallback?: boolean;
  description?: Record<string, unknown>;
  newCache?: Cache;
};

const normalizeText = (value: string) =>
  value.replace(/\s+/g, " ").trim().toLowerCase();

export class Replayer {
  private readonly cacheUpdates: { id: number; cache: Cache }[] = [];
  constructor(
    private readonly native: NativeCall,
    private readonly options: ReplayOptions = {},
  ) {}

  private timeout(step: Step) {
    return step.timeoutMs ?? this.options.stepTimeoutMs ?? 5000;
  }
  private checkCancelled() {
    if (this.options.cancelled?.())
      throw new Divergence(
        "cancelled",
        "cancelled",
        "The replay was cancelled before this step; nothing was sent for it.",
      );
  }

  private async observe(app: string): Promise<Observation> {
    return (await this.native("observe", { app })) as unknown as Observation;
  }

  /** Resolves a target in a fresh observation with the ordered fallback chain. */
  async resolve(step: Step, target: Target): Promise<Resolved> {
    const app = step.app;
    let observation = await this.observe(app);
    if (target.elementId !== undefined) {
      const row = observation.elements.find(
        (item) => item.elementId === target.elementId,
      );
      if (!row)
        throw new Divergence(
          "diverged",
          "target_not_found",
          `Element ${target.elementId} is no longer in ${app}. Observe again and choose a current element.`,
        );
      return {
        observationId: observation.observationId,
        elementId: row.elementId,
        strategy: "element_id",
        cache: "none",
        description: { element: row },
      };
    }
    if (target.fragile && target.point && !target.role)
      return this.resolvePoint(target, observation);
    const cached = this.options.useCache !== false ? step.cache : undefined;
    if (!target.role && target.text && step.do === "click") {
      if (cached?.strategy === "ocr_text") {
        const hit = await this.resolveText(step, target, cached).catch(
          () => undefined,
        );
        if (hit) return { ...hit, strategy: "cache", cache: "hit" };
      }
      const hit = await this.resolveText(step, target);
      if (hit)
        return { ...hit, strategy: "ocr", cache: cached ? "stale" : "none" };
      throw new Divergence(
        "diverged",
        "target_not_found",
        `The text "${target.text}" is not visible in ${app}.`,
        target,
      );
    }
    if (!target.role)
      throw new Divergence(
        "invalid",
        "workflow_invalid",
        `Step ${step.id} has a target without a role`,
      );
    const useCache = cached;
    if (useCache && step.cache?.strategy === "ocr_text") {
      const hit = await this.resolveText(step, target, step.cache).catch(
        () => undefined,
      );
      if (hit) return { ...hit, cache: "hit", strategy: "cache" };
      // The text read replaced the app's observation; resolve against a fresh one.
      observation = await this.observe(app);
    }
    const ask = async (current: Observation) =>
      (await this.native("workflow_resolve", {
        observationId: current.observationId,
        target,
        ...(useCache && step.cache?.indexPath ? { cache: step.cache } : {}),
      })) as Record<string, unknown>;
    let result = await ask(observation);
    if (!result.resolved) {
      // Not there yet: wait for it with the existing event-driven waits, then resolve again.
      const conditions = this.appearConditions(target);
      if (conditions.length) {
        try {
          const waited = await this.native("wait", {
            app,
            conditions,
            mode: "any",
            timeoutMs: this.timeout(step),
            observe: true,
          });
          if (waited.observation) {
            observation = waited.observation as unknown as Observation;
            result = await ask(observation);
          }
        } catch (error) {
          if (errorCode(error) !== "wait_timeout") throw error;
        }
      }
    }
    if (result.resolved) {
      const tried = (result.tried as { strategy: string }[]) ?? [];
      const strategy = String(result.strategy);
      return {
        observationId: observation.observationId,
        elementId: String(result.elementId),
        strategy,
        cache:
          strategy === "cache"
            ? "hit"
            : tried.some((item) => item.strategy === "cache")
              ? "stale"
              : "none",
        windowFallback: result.windowFallback === true,
        description: result,
        newCache: this.cacheFrom(result, strategy),
      };
    }
    if (step.do === "click" && (target.text || target.name)) {
      const hit = await this.resolveText(step, target).catch((error) => {
        if (error instanceof Divergence) throw error;
        return undefined;
      });
      if (hit)
        return { ...hit, cache: useCache ? "stale" : "none", strategy: "ocr" };
    }
    const code = String(result.code ?? "target_not_found");
    throw new Divergence(
      "diverged",
      code,
      code === "target_ambiguous"
        ? `More than one element matches ${describeTarget(target)}; replay does not choose.`
        : code === "window_not_found"
          ? `No window titled "${target.window?.title}" in ${app}.`
          : `No element matches ${describeTarget(target)} in ${app}.`,
      target,
      {
        tried: result.tried,
        candidates: result.candidates,
        windows: result.windows,
      },
    );
  }

  private appearConditions(target: Target): WaitCondition[] {
    const conditions: WaitCondition[] = [];
    if (target.identifier)
      conditions.push({
        kind: "element",
        state: "appears",
        match: {
          role: target.role,
          identifier: target.identifier,
          exact: true,
        },
      });
    const field =
      target.nameSource === "title"
        ? "title"
        : target.nameSource === "description"
          ? "description"
          : target.nameSource === "value"
            ? "value"
            : undefined;
    if (target.name && field)
      conditions.push({
        kind: "element",
        state: "appears",
        match: { role: target.role, [field]: target.name, exact: true },
      });
    return conditions;
  }

  private cacheFrom(
    result: Record<string, unknown>,
    strategy: string,
  ): Cache | undefined {
    const element = result.element as Record<string, unknown> | undefined;
    const window = result.window as { title?: string } | undefined;
    const frame = element?.frame as { width: number; height: number };
    if (!element || !Array.isArray(result.indexPath)) return undefined;
    return {
      strategy: strategy === "cache" ? "cache" : strategy,
      windowTitle: window?.title,
      indexPath: result.indexPath as number[],
      role: String(element.role ?? ""),
      subrole: String(element.subrole ?? ""),
      identifier: String(element.identifier ?? ""),
      name: String(element.name ?? ""),
      ...(frame ? { size: { width: frame.width, height: frame.height } } : {}),
      validatedAt: new Date().toISOString(),
    };
  }

  private windowFor(observation: Observation, target: Target) {
    const titled = observation.windows.filter(
      (window) => !target.window?.title || window.title === target.window.title,
    );
    if (titled.length === 1) return { window: titled[0], fallback: false };
    if (titled.length === 0 && observation.windows.length === 1)
      return { window: observation.windows[0], fallback: true };
    throw new Divergence(
      "diverged",
      titled.length ? "window_ambiguous" : "window_not_found",
      titled.length
        ? `Several windows are titled "${target.window?.title}".`
        : `No window titled "${target.window?.title}".`,
      target.window,
      { windows: observation.windows.map((window) => window.title) },
    );
  }

  private async resolvePoint(
    target: Target,
    observation: Observation,
  ): Promise<Resolved> {
    const { window, fallback } = this.windowFor(observation, target);
    const point = target.point as { x: number; y: number };
    if (point.x > window.bounds.Width || point.y > window.bounds.Height)
      throw new Divergence(
        "diverged",
        "target_not_found",
        `The recorded point lies outside the window "${window.title}", which is smaller now.`,
        target,
        { window: window.bounds },
      );
    return {
      observationId: observation.observationId,
      point: { x: window.bounds.X + point.x, y: window.bounds.Y + point.y },
      strategy: "window_point",
      cache: "none",
      windowFallback: fallback,
    };
  }

  /** OCR fallback: exactly one line, or one run of words, with the target's visible text. */
  private async resolveText(
    step: Step,
    target: Target,
    cache?: Cache,
  ): Promise<Omit<Resolved, "cache" | "strategy"> | undefined> {
    const text = cache?.text ?? target.text ?? target.name;
    if (!text) return undefined;
    const observation = await this.observe(step.app);
    const { window, fallback } = this.windowFor(observation, target);
    const read = (await this.native("read_text", {
      app: step.app,
      windowId: window.windowId,
      includeObservation: true,
      includeWords: true,
    })) as {
      observationId: string;
      ocr: {
        lines: {
          text: string;
          bounds: { x: number; y: number; width: number; height: number };
          words?: {
            text: string;
            bounds: { x: number; y: number; width: number; height: number };
          }[];
        }[];
      };
    };
    const wanted = normalizeText(text);
    const boxes: { x: number; y: number; width: number; height: number }[] = [];
    for (const line of read.ocr.lines) {
      if (normalizeText(line.text) === wanted) {
        boxes.push(line.bounds);
        continue;
      }
      const words = line.words ?? [];
      for (let start = 0; start < words.length; start++) {
        let joined = "";
        for (let end = start; end < words.length; end++) {
          joined = normalizeText(`${joined} ${words[end].text}`);
          if (joined === wanted) {
            const run = words.slice(start, end + 1).map((word) => word.bounds);
            const x = Math.min(...run.map((box) => box.x));
            const y = Math.min(...run.map((box) => box.y));
            boxes.push({
              x,
              y,
              width: Math.max(...run.map((box) => box.x + box.width)) - x,
              height: Math.max(...run.map((box) => box.y + box.height)) - y,
            });
          }
          if (joined.length >= wanted.length) break;
        }
      }
    }
    if (boxes.length !== 1) {
      if (boxes.length > 1)
        throw new Divergence(
          "diverged",
          "target_ambiguous",
          `The text "${text}" appears ${boxes.length} times in "${window.title}"; replay does not choose.`,
          target,
          { matches: boxes },
        );
      return undefined;
    }
    const box = boxes[0];
    const center = {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
    };
    const relativeCenter = {
      x: center.x - window.bounds.X,
      y: center.y - window.bounds.Y,
    };
    if (
      cache?.relativeCenter &&
      (Math.abs(cache.relativeCenter.x - relativeCenter.x) > 8 ||
        Math.abs(cache.relativeCenter.y - relativeCenter.y) > 8)
    )
      return undefined;
    return {
      observationId: read.observationId,
      point: center,
      windowFallback: fallback,
      newCache: {
        strategy: "ocr_text",
        windowTitle: window.title,
        text,
        relativeCenter,
        validatedAt: new Date().toISOString(),
      },
    };
  }

  /** The current state of what an expectation looked for, for the divergence report. */
  private async observedFor(step: Step, conditions: WaitCondition[]) {
    try {
      const observation = await this.observe(step.app);
      const roles = new Set(
        conditions.flatMap((condition) =>
          condition.kind === "element" && condition.match.role
            ? [condition.match.role]
            : [],
        ),
      );
      return {
        windows: observation.windows.map((window) => window.title),
        elements: observation.elements
          .filter((item) => roles.has(item.role))
          .slice(0, 12)
          .map(({ role, title, value, description }) => ({
            role,
            ...(title ? { title } : {}),
            ...(value ? { value: value.slice(0, 200) } : {}),
            ...(description ? { description } : {}),
          })),
      };
    } catch (error) {
      return { error: errorCode(error) };
    }
  }

  private current?: Step;
  private lastEffect?: string;
  /** The activity-timeline line of the current step's actions (never typed values). */
  private summary(): Record<string, string> {
    const step = this.current;
    const line = [this.options.summary, step?.label ?? step?.summary]
      .filter(Boolean)
      .join(": ")
      .slice(0, 200);
    return line ? { summary: line } : {};
  }
  /** Every action of a step: its summary, and no effect settle when an expectation follows. */
  private async dispatch(
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const expectation = this.current?.expect;
    const result = await this.native("act", {
      ...args,
      successor: false,
      ...this.summary(),
      ...(expectation?.conditions?.length || expectation?.target
        ? { settleMs: 0 }
        : {}),
    });
    const kind = (result.effect as { kind?: unknown } | undefined)?.kind;
    if (typeof kind === "string") this.lastEffect = kind;
    return result;
  }

  private async act(
    resolved: Resolved,
    operation: string,
    extra: Record<string, unknown> = {},
  ) {
    return this.dispatch({
      observationId: resolved.observationId,
      operation,
      delivery: "background",
      // Typing goes to the focused element, which focusCheck verified; it takes no element id.
      ...(operation === "type_text" || operation === "paste"
        ? {}
        : resolved.elementId !== undefined
          ? operation === "scroll_to"
            ? { targetElementId: resolved.elementId }
            : { elementId: resolved.elementId }
          : resolved.point
            ? { x: resolved.point.x, y: resolved.point.y }
            : {}),
      ...extra,
    });
  }

  /** One action with the single permitted re-resolution after a refusal that sent nothing. */
  private async targeted(
    step: Step,
    operation: string,
    extra: (resolved: Resolved) => Record<string, unknown> = () => ({}),
    before?: (resolved: Resolved) => Promise<void>,
  ): Promise<Resolved> {
    const target = step.target as Target;
    for (let attempt = 0; ; attempt++) {
      const resolved = await this.resolve(step, target);
      await before?.(resolved);
      this.checkCancelled();
      try {
        await this.act(resolved, operation, extra(resolved));
        return resolved;
      } catch (error) {
        if (attempt === 0 && refusedBeforeInput.has(errorCode(error))) continue;
        throw error;
      }
    }
  }

  private async focusCheck(step: Step, resolved: Resolved) {
    const focused = await this.native("workflow_describe", {
      observationId: resolved.observationId,
      focused: true,
    });
    if (focused.elementId !== resolved.elementId)
      throw new Divergence(
        "diverged",
        "focus_mismatch",
        `Typing would go to ${focused.found ? describeTarget(focused.element as Target) : "no focused element"}, not to ${describeTarget(step.target)}; nothing was typed.`,
        step.target,
        { focused: focused.found ? focused.element : null },
      );
  }

  async runStep(step: Step, params: Record<string, string>) {
    const value =
      step.value !== undefined ? expand(step.value, params) : undefined;
    let resolved: Resolved | undefined;
    let waited = false;
    switch (step.do) {
      case "click":
        resolved = await this.targeted(step, "click", () => ({
          button: step.button ?? "left",
          count: step.count ?? 1,
          ...(step.key ? { key: step.key } : {}),
        }));
        break;
      case "set_value":
      case "type_text":
      case "paste":
        if (step.secret)
          throw new Divergence(
            "needs_user",
            "needs_user",
            `Step ${step.id} enters a secret (${step.param ?? "secure field"}) in ${describeTarget(step.target)}. Replay never types secrets; ask the user to enter it, then continue from step ${step.id + 1}.`,
            step.target,
          );
        if (step.do === "set_value")
          resolved = await this.targeted(step, "set_value", () => ({
            text: value,
            ...(step.options ?? {}),
          }));
        else if (step.target)
          resolved = await this.targeted(
            step,
            step.do,
            () => ({
              text: value,
              ...(step.do === "paste" ? { format: "text" } : {}),
              ...(step.options ?? {}),
            }),
            (current) => this.focusCheck(step, current),
          );
        else {
          const observation = await this.observe(step.app);
          await this.dispatch({
            observationId: observation.observationId,
            operation: step.do,
            delivery: "background",
            text: value,
            ...(step.options ?? {}),
            ...(step.do === "paste" ? { format: "text" } : {}),
          });
        }
        break;
      case "press_key": {
        const observation = await this.observe(step.app);
        this.checkCancelled();
        await this.dispatch({
          observationId: observation.observationId,
          operation: "press_key",
          delivery: "background",
          key: step.key,
        });
        break;
      }
      case "secondary_action":
        resolved = await this.targeted(step, "secondary_action", () => ({
          action: step.action,
        }));
        break;
      case "select_text":
        resolved = await this.targeted(step, "select_text", () => ({
          text: value,
          ...(step.selection ?? {}),
        }));
        break;
      case "scroll":
        resolved = await this.targeted(step, "scroll", () => ({
          ...(step.scroll ?? {}),
        }));
        break;
      case "scroll_to":
        resolved = await this.targeted(step, "scroll_to", () => ({
          ...(step.scroll ?? {}),
        }));
        break;
      case "drag": {
        const from = await this.resolve(step, step.target as Target);
        const to = await this.resolve(step, step.to as Target);
        const point = (item: Resolved) => item.point;
        if (!point(from) || !point(to))
          throw new Divergence(
            "invalid",
            "workflow_invalid",
            `Drag step ${step.id} needs point targets`,
          );
        this.checkCancelled();
        await this.dispatch({
          observationId: to.observationId,
          operation: "drag",
          delivery: "background",
          x: from.point?.x,
          y: from.point?.y,
          to_x: to.point?.x,
          to_y: to.point?.y,
        });
        resolved = from;
        break;
      }
      case "menu": {
        const observation = await this.observe(step.app);
        this.checkCancelled();
        await this.dispatch({
          observationId: observation.observationId,
          operation: "menu_invoke",
          path: step.menuPath,
        });
        break;
      }
      case "wait":
        try {
          // The wait is its own check.
          waited = true;
          await this.native("wait", {
            app: step.app,
            conditions: expand(step.conditions ?? [], params),
            mode: step.mode ?? "any",
            timeoutMs: this.timeout(step),
            observe: false,
          });
        } catch (error) {
          if (errorCode(error) !== "wait_timeout") throw error;
          throw new Divergence(
            "diverged",
            "wait_timeout",
            `The recorded wait did not match within ${this.timeout(step)} ms.`,
            step.conditions,
            await this.observedFor(step, step.conditions ?? []),
          );
        }
        break;
      case "launch":
        await this.native("start_app", {
          app: step.app,
          ...step.launch,
          ...this.summary(),
        });
        break;
      case "activate":
        await this.native("activate_app", {
          app: step.app,
          ...this.summary(),
        });
        break;
      case "window":
        await this.native("window", {
          app: step.app,
          operation: step.window?.operation,
          ...(step.window?.args ?? {}),
          ...this.summary(),
        });
        break;
    }
    let verified: boolean | null = waited ? true : null;
    const own = step.expect?.target
      ? this.targetCondition(resolved, expand(step.expect.target, params))
      : undefined;
    if (step.expect?.conditions?.length || own) {
      const conditions = [
        ...(own ? [own] : []),
        ...expand(step.expect?.conditions ?? [], params),
      ];
      try {
        await this.native("wait", {
          app: step.app,
          conditions,
          mode: "all",
          timeoutMs: step.expect?.timeoutMs ?? this.timeout(step),
          observe: false,
        });
        verified = true;
      } catch (error) {
        if (errorCode(error) !== "wait_timeout") throw error;
        throw new Divergence(
          "diverged",
          "expectation_failed",
          `Step ${step.id} was dispatched, but the app does not show what the recording saw afterwards.`,
          conditions,
          await this.observedFor(step, conditions),
        );
      }
    }
    if (resolved?.newCache)
      this.cacheUpdates.push({ id: step.id, cache: resolved.newCache });
    return { resolved, verified };
  }

  /** The acted element as it is now (live identifier or name), with the expected value or title. */
  private targetCondition(
    resolved: Resolved | undefined,
    expected: { value?: string; title?: string },
  ): WaitCondition | undefined {
    const element = resolved?.description?.element as
      | Record<string, string | undefined>
      | undefined;
    if (!element?.role) return undefined;
    const match: WaitMatch = { role: element.role, exact: true };
    if (element.identifier) match.identifier = element.identifier;
    else if (element.nameSource === "description" && element.description)
      match.description = element.description;
    else if (element.title && expected.title === undefined)
      match.title = element.title;
    if (expected.value !== undefined) match.value = expected.value;
    if (expected.title !== undefined) match.title = expected.title;
    return { kind: "element", state: "appears", match };
  }

  /** Runs steps in order; never throws for a step failure, it reports. */
  async run(
    steps: Step[],
    params: Record<string, string>,
    name?: string,
  ): Promise<ReplayReport> {
    const started = Date.now();
    const records: StepRecord[] = [];
    const first = Math.max(1, this.options.fromStep ?? 1);
    const report = (
      status: ReplayStatus,
      extra: Partial<ReplayReport> = {},
    ): ReplayReport => ({
      ok: status === "completed",
      ...(name ? { workflow: name } : {}),
      status,
      completedSteps: records.length,
      totalSteps: steps.length,
      steps: records,
      unverifiedSteps: records
        .filter((item) => item.verified !== true)
        .map((item) => item.id),
      cacheUpdates: this.cacheUpdates,
      durationMs: Date.now() - started,
      ...extra,
    });
    for (const [index, step] of steps.entries()) {
      if (step.id < first) continue;
      const stepStarted = Date.now();
      const summary =
        step.summary ?? `${step.do} ${describeTarget(step.target)}`;
      this.current = step;
      this.lastEffect = undefined;
      try {
        this.checkCancelled();
        const { resolved, verified } = await this.runStep(step, params);
        records.push({
          id: step.id,
          summary,
          do: step.do,
          ...(resolved
            ? {
                resolution: {
                  strategy: resolved.strategy,
                  cache: resolved.cache,
                  ...(resolved.windowFallback ? { windowFallback: true } : {}),
                },
              }
            : {}),
          verified,
          ...(this.lastEffect ? { effect: this.lastEffect } : {}),
          ms: Date.now() - stepStarted,
        });
      } catch (error) {
        const stoppedAt = {
          id: step.id,
          index,
          summary,
          do: step.do,
          ...(step.target ? { target: step.target } : {}),
        };
        if (error instanceof Divergence)
          return report(error.status, {
            stoppedAt,
            code: error.code,
            message: error.message,
            expected: error.expected,
            observed: error.observed,
            handoff: handoff(error.status, step, error.message),
          });
        const code = errorCode(error);
        const status: ReplayStatus =
          code === "background_work_refused"
            ? "cancelled"
            : interruptionCodes.has(code)
              ? "interrupted"
              : uncertainCodes.has(code)
                ? "uncertain"
                : "diverged";
        return report(status, {
          stoppedAt,
          code,
          message: errorText(error),
          handoff: handoff(status, step, errorText(error)),
        });
      }
    }
    return report("completed");
  }
}

function handoff(status: ReplayStatus, step: Step, message: string): string {
  const where = `step ${step.id} (${step.summary ?? step.do})`;
  switch (status) {
    case "uncertain":
      return `The outcome of ${where} is unknown. Observe the app before deciding; do not repeat the step.`;
    case "interrupted":
      return `The user is using the app at ${where}. Wait, observe again, then continue by hand.`;
    case "needs_user":
      return message;
    case "cancelled":
      return `The replay was cancelled before ${where}. Observe before continuing.`;
    default:
      return `Replay stopped at ${where}: ${message} Observe the app and continue from this step yourself.`;
  }
}

/** Polls `read` until it reports something other than `waiting`; used by teach and demonstrations. */
export async function pollUntil(
  read: () => Promise<Record<string, unknown>>,
  cancelled: () => boolean,
  intervalMs = 120,
): Promise<Record<string, unknown>> {
  for (;;) {
    const state = await read();
    if (state.state !== "waiting" && state.state !== "recording") return state;
    if (cancelled()) return { ...state, state: "cancelled" };
    await sleep(intervalMs);
  }
}

/**
 * MCP results for macos_workflow and macos_teach. `content` always carries the whole result as
 * text (Claude Code reads only content); structuredContent repeats it (Codex reads only that when
 * it is set); src/result-shape.ts shapes both per client. Images go in content only.
 */
export function toolResult(
  output: Record<string, unknown>,
  lead: string | undefined,
  images: { data: string; mimeType: string }[] = [],
) {
  return {
    ...(output.ok === false ? { isError: true } : {}),
    content: [
      {
        type: "text" as const,
        text: `${lead ? `${lead}\n` : ""}${JSON.stringify(output)}`,
      },
      ...images.map((image) => ({ type: "image" as const, ...image })),
    ],
    // src/result-shape.ts drops it for single-form clients and MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off.
    structuredContent: output,
  };
}
