import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryArg, summaryInput } from "./activity.js";
import { waitCondition } from "./waits.js";
import {
  errorCode,
  type NativeCall,
  pollUntil,
  Replayer,
  type ReplayReport,
  type Step,
  stepKinds,
  type Target,
  toolResult,
} from "./workflow-replay.js";
import { fail } from "./workflows.js";

/**
 * Teach mode (docs/features/teach.md): one tooltip per step, anchored to a real control or a
 * window region, in a panel that never takes the user's focus. The user presses Next (the step's
 * actions then run through the workflow replayer, with fresh resolution and expectation checks)
 * or Exit. Shared by cua.teach and the macos_teach tool.
 */
export type TeachAnchor = {
  elementId?: string;
  target?: Target & { window?: { title: string } | string };
  region?: { x: number; y: number; width: number; height: number };
  window?: string | number;
};
export type TeachAction = Omit<Step, "id" | "app"> & { app?: string };
export type TeachStep = {
  explanation: string;
  title?: string;
  nextPreview?: string;
  anchor?: TeachAnchor;
  actions?: TeachAction[];
  timeoutMs?: number;
};
export type TeachOptions = {
  capture?: boolean;
  cancelled?: () => boolean;
  /** Activity-timeline line for the overlay and its actions (src/activity.ts). */
  summary?: string;
};
type Row = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  depth?: number;
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = {
  observationId: string;
  app: { name: string; bundleId: string };
  elements: Row[];
  windows: {
    windowId: number;
    title: string;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
};
export type TeachStepResult = {
  index: number;
  pressed: string;
  answeredAfterMs?: number;
  shown: Record<string, unknown>;
  actions?: ReplayReport;
};
export type TeachResult = {
  status: string;
  completed: number;
  total: number;
  exitedAtStep?: number;
  steps: TeachStepResult[];
  state?: { observationId: string; text: string };
  screenshot?: { data: string; mimeType: string; windowId: number };
  focus: {
    frontmostChanged: boolean;
    workerBecameActive: boolean;
    panelBecameKey: boolean;
  };
};

function checkSteps(steps: TeachStep[]) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 20)
    fail("invalid_teach_step", "Teach mode takes 1 to 20 steps");
  for (const [index, step] of steps.entries()) {
    const text = (step?.explanation ?? "").trim();
    if (!text || text.length > 2000)
      fail(
        "invalid_teach_step",
        `Step ${index + 1}: explanation must be 1–2000 characters`,
      );
    for (const key of ["title", "nextPreview"] as const)
      if ((step[key]?.length ?? 0) > 2000)
        fail(
          "invalid_teach_step",
          `Step ${index + 1}: ${key} is longer than 2000 characters`,
        );
    if ((step.actions?.length ?? 0) > 20)
      fail("invalid_teach_step", `Step ${index + 1}: at most 20 actions`);
  }
}

/** A compact, current view of the app for the agent after the user pressed Next. */
export function summarizeState(observation: Observation, limit = 150): string {
  const rows = observation.elements.slice(0, limit).map((row) => {
    const parts = [
      `${"  ".repeat(Math.max(0, (row.depth ?? 1) - 1))}[${row.elementId}] ${row.role}`,
    ];
    if (row.title) parts.push(JSON.stringify(row.title));
    if (row.description)
      parts.push(`description=${JSON.stringify(row.description)}`);
    if (row.value)
      parts.push(`value=${JSON.stringify(row.value.slice(0, 200))}`);
    return parts.join(" ");
  });
  const more =
    observation.elements.length > limit
      ? `\n[${observation.elements.length - limit} more elements]`
      : "";
  return `${observation.app.name} (${observation.app.bundleId}), observation ${observation.observationId}:\n${rows.join("\n")}${more}`;
}

async function anchorFor(
  native: NativeCall,
  app: string,
  anchor: TeachAnchor | undefined,
): Promise<{
  frame: Record<string, number>;
  windowId?: number;
  highlight: boolean;
  source: string;
}> {
  const observation = (await native("observe", {
    app,
  })) as unknown as Observation;
  const windowOf = (x: number, y: number) =>
    observation.windows.find(
      (window) =>
        x >= window.bounds.X &&
        y >= window.bounds.Y &&
        x <= window.bounds.X + window.bounds.Width &&
        y <= window.bounds.Y + window.bounds.Height,
    );
  const pickWindow = () => {
    const wanted = anchor?.window;
    const matches = observation.windows.filter((window) =>
      wanted === undefined
        ? true
        : typeof wanted === "number"
          ? window.windowId === wanted
          : window.title === wanted,
    );
    if (matches.length !== 1)
      fail(
        "teach_region_invalid",
        matches.length
          ? `Several windows of ${app} match; pass anchor.window as a window id`
          : `No window of ${app} matches ${JSON.stringify(wanted)}`,
      );
    return matches[0];
  };
  if (!anchor || (!anchor.elementId && !anchor.target && !anchor.region)) {
    const window = pickWindow();
    const { X: x, Y: y, Width: width, Height: height } = window.bounds;
    return {
      frame: { x, y, width, height },
      windowId: window.windowId,
      highlight: false,
      source: "window",
    };
  }
  if (anchor.region) {
    const window = pickWindow();
    const { x, y, width, height } = anchor.region;
    if (
      ![x, y, width, height].every(Number.isFinite) ||
      x < 0 ||
      y < 0 ||
      width < 1 ||
      height < 1 ||
      x + width > window.bounds.Width + 0.5 ||
      y + height > window.bounds.Height + 0.5
    )
      fail(
        "teach_region_invalid",
        `The region must lie inside the window "${window.title}" (${window.bounds.Width}×${window.bounds.Height} points)`,
      );
    return {
      frame: { x: window.bounds.X + x, y: window.bounds.Y + y, width, height },
      windowId: window.windowId,
      highlight: true,
      source: "region",
    };
  }
  let bounds: Row["bounds"];
  if (anchor.elementId !== undefined) {
    bounds = observation.elements.find(
      (row) => row.elementId === anchor.elementId,
    )?.bounds;
    if (!bounds)
      fail(
        "teach_anchor_not_found",
        `Element ${anchor.elementId} is not in the current observation of ${app}`,
      );
  } else {
    const raw = anchor.target as TeachAnchor["target"] & object;
    const target: Target = {
      ...raw,
      ...(typeof raw.window === "string"
        ? { window: { title: raw.window } }
        : {}),
    } as Target;
    try {
      const resolved = await new Replayer(native).resolve(
        { id: 0, do: "click", app, target },
        target,
      );
      const element = (resolved.description?.element ?? {}) as {
        frame?: Row["bounds"];
        bounds?: Row["bounds"];
      };
      bounds = element.frame ?? element.bounds;
    } catch (error) {
      const code = errorCode(error);
      fail(
        code === "target_ambiguous"
          ? "teach_anchor_ambiguous"
          : "teach_anchor_not_found",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!bounds)
      fail("teach_anchor_not_found", "The anchor element exposes no frame");
  }
  const frame = bounds as NonNullable<Row["bounds"]>;
  if (frame.width < 1 || frame.height < 1)
    fail("teach_anchor_not_found", "The anchor element has no visible size");
  return {
    frame,
    windowId: windowOf(frame.x + frame.width / 2, frame.y + frame.height / 2)
      ?.windowId,
    highlight: true,
    source: anchor.elementId !== undefined ? "element" : "target",
  };
}

export async function runTeach(
  native: NativeCall,
  app: string,
  steps: TeachStep[],
  options: TeachOptions = {},
): Promise<TeachResult> {
  checkSteps(steps);
  const cancelled = options.cancelled ?? (() => false);
  const results: TeachStepResult[] = [];
  const focus = {
    frontmostChanged: false,
    workerBecameActive: false,
    panelBecameKey: false,
  };
  const result = (
    status: string,
    extra: Partial<TeachResult> = {},
  ): TeachResult => ({
    status,
    completed: results.filter((item) => item.pressed === "next").length,
    total: steps.length,
    steps: results,
    focus,
    ...extra,
  });
  let lastObservation: Observation | undefined;
  for (const [index, step] of steps.entries()) {
    const anchor = await anchorFor(native, app, step.anchor);
    const shown = await native("teach_show", {
      app,
      ...summaryArg(options),
      anchor: anchor.frame,
      ...(anchor.windowId ? { windowId: anchor.windowId } : {}),
      highlight: anchor.highlight,
      explanation: step.explanation,
      title: step.title ?? "",
      nextPreview: step.nextPreview ?? "",
      step: steps.length > 1 ? `Step ${index + 1} of ${steps.length}` : "",
      nextLabel: index === steps.length - 1 ? "Done" : "Next",
      exitLabel: "Exit",
      timeoutMs: step.timeoutMs ?? 600000,
    });
    const frontmost = shown.frontmostPid;
    const answer = await pollUntil(async () => {
      const state = await native("teach_poll", { teachId: shown.teachId });
      if (state.frontmostPid !== frontmost) focus.frontmostChanged = true;
      if (state.workerIsActive === true) focus.workerBecameActive = true;
      if (state.panelIsKey === true) focus.panelBecameKey = true;
      return state;
    }, cancelled);
    if (answer.state === "cancelled")
      await native("teach_close", { teachId: shown.teachId }).catch(() => {});
    const record: TeachStepResult = {
      index: index + 1,
      pressed: String(answer.state),
      ...(typeof answer.answeredAfterMs === "number"
        ? { answeredAfterMs: answer.answeredAfterMs }
        : {}),
      shown: { ...shown, anchorSource: anchor.source },
    };
    results.push(record);
    if (answer.state === "exit")
      return result("exited", { exitedAtStep: index + 1 });
    if (answer.state !== "next") return result(String(answer.state));
    if (step.actions?.length) {
      const report = await new Replayer(native, {
        cancelled,
        ...summaryArg(options),
      }).run(
        step.actions.map((action, position) => ({
          ...action,
          id: position + 1,
          app: action.app ?? app,
        })),
        {},
      );
      record.actions = report;
      if (!report.ok) return result("action_failed");
    }
    lastObservation = (await native("observe", {
      app,
    })) as unknown as Observation;
  }
  const extra: Partial<TeachResult> = {};
  if (lastObservation)
    extra.state = {
      observationId: lastObservation.observationId,
      text: summarizeState(lastObservation),
    };
  if (options.capture) {
    try {
      const captured = await native("observe_with_screenshot", { app });
      const screenshot = captured.screenshot as {
        data: string;
        mimeType: string;
        windowId: number;
      };
      extra.screenshot = {
        data: screenshot.data,
        mimeType: screenshot.mimeType,
        windowId: screenshot.windowId,
      };
      extra.state = {
        observationId: String(captured.observationId),
        text: summarizeState(captured as unknown as Observation),
      };
    } catch (error) {
      extra.state = {
        ...(extra.state ?? { observationId: "", text: "" }),
        text: `${extra.state?.text ?? ""}\n[Screenshot unavailable: ${errorCode(error)}]`,
      };
    }
  }
  return result("completed", extra);
}

export const teachDocumentation =
  "Teach mode (docs/features/teach.md): await cua.teach(app, [{explanation, title?, nextPreview?, anchor?: {elementId | target: {role, name?, identifier?, window?} | region: {x,y,width,height}, window?}, actions?: [{do:'click', target:{…}} …]}], {capture?, summary?}) shows a tooltip anchored to the control in a panel that never takes the user's focus and waits (up to 10 min per step; give the js call a matching timeout_ms) for Next or Exit. On Next the step's actions run with fresh resolution and checks; the result has the fresh state. Actions needing the foreground follow the user's foreground policy.";

export function createTeach(
  native: NativeCall,
  emit: (
    item:
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string },
  ) => void,
) {
  return async (
    app: string,
    steps: TeachStep[],
    options: TeachOptions & { emit?: boolean } = {},
  ) => {
    const result = await runTeach(native, app, steps, options);
    if (options.emit !== false) {
      emit({
        type: "text",
        text: `Teach ${result.status}: ${result.completed}/${result.total} steps${result.exitedAtStep ? `, the user exited at step ${result.exitedAtStep}` : ""}.${result.state ? `\n${result.state.text}` : ""}`,
      });
      if (result.screenshot)
        emit({
          type: "image",
          data: result.screenshot.data,
          mimeType: result.screenshot.mimeType,
        });
    }
    return result;
  };
}

const targetInput = z
  .object({
    role: z.string().max(200).optional(),
    subrole: z.string().max(200).optional(),
    identifier: z.string().max(1000).optional(),
    name: z.string().max(1000).optional(),
    text: z.string().max(1000).optional(),
    window: z.string().max(1000).optional().describe("Window title"),
    elementId: z
      .string()
      .max(20)
      .optional()
      .describe("Stable element id from a current observation"),
  })
  .describe(
    "Semantic target: role with name (title, description or label) and/or identifier",
  );
const toTarget = (input?: z.infer<typeof targetInput>): Target | undefined =>
  input && {
    ...input,
    window: input.window ? { title: input.window } : undefined,
  };

export function registerTeachTool(server: McpServer, request: NativeCall) {
  server.registerTool(
    "macos_teach",
    {
      title: "Teach the user step by step",
      description:
        "Show 1–20 steps as tooltips anchored to an element (elementId or semantic target) or a window region, in a panel that never takes the user's focus. Each step waits for the user's Next (then its optional actions run with fresh resolution and expectation checks) or Exit. Returns per-step answers, action reports and the fresh app state. Long-running: allow up to timeoutMs per step.",
      inputSchema: z.object({
        ...summaryInput,
        app: z.string().min(1).max(1024),
        steps: z
          .array(
            z.object({
              explanation: z.string().min(1).max(2000),
              title: z.string().max(2000).optional(),
              nextPreview: z.string().max(2000).optional(),
              anchor: z
                .object({
                  elementId: z.string().max(20).optional(),
                  target: targetInput.optional(),
                  region: z
                    .object({
                      x: z.number(),
                      y: z.number(),
                      width: z.number(),
                      height: z.number(),
                    })
                    .optional()
                    .describe("Window-relative points"),
                  window: z.union([z.string(), z.number().int()]).optional(),
                })
                .optional(),
              actions: z
                .array(
                  z.object({
                    do: z.enum(stepKinds),
                    label: z
                      .string()
                      .max(200)
                      .optional()
                      .describe("Timeline line for this action"),
                    target: targetInput.optional(),
                    value: z.string().max(100000).optional(),
                    key: z.string().max(100).optional(),
                    action: z.string().max(100).optional(),
                    menuPath: z.array(z.string()).optional(),
                    button: z.enum(["left", "right", "middle"]).optional(),
                    count: z.number().int().min(1).max(3).optional(),
                    expect: z
                      .object({
                        conditions: z.array(waitCondition).min(1).max(8),
                        timeoutMs: z.number().int().optional(),
                      })
                      .optional(),
                  }),
                )
                .max(20)
                .optional(),
              timeoutMs: z.number().int().min(1000).max(3600000).optional(),
            }),
          )
          .min(1)
          .max(20),
        capture: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx: { mcpReq?: { signal?: AbortSignal } }) => {
      const signal = ctx?.mcpReq?.signal;
      try {
        const steps: TeachStep[] = args.steps.map((step) => ({
          ...step,
          anchor: step.anchor && {
            ...step.anchor,
            target: toTarget(step.anchor.target),
          },
          actions: step.actions?.map((action) => ({
            ...action,
            target: toTarget(action.target),
          })) as TeachAction[] | undefined,
        }));
        const result = await runTeach(request, args.app, steps, {
          ...summaryArg(args),
          capture: args.capture,
          cancelled: () => signal?.aborted === true,
        });
        const { screenshot, ...data } = result;
        const output = {
          ok: true,
          data: {
            ...data,
            ...(screenshot
              ? {
                  screenshot: {
                    windowId: screenshot.windowId,
                    mimeType: screenshot.mimeType,
                    note: "Attached as an image item in content only.",
                  },
                }
              : {}),
          } as Record<string, unknown>,
        };
        return toolResult(
          output,
          `Teach ${result.status}: ${result.completed}/${result.total} steps${result.exitedAtStep ? `, the user exited at step ${result.exitedAtStep}` : ""}.`,
          screenshot
            ? [{ data: screenshot.data, mimeType: screenshot.mimeType }]
            : [],
        );
      } catch (error) {
        return toolResult(
          {
            ok: false,
            error: {
              code: errorCode(error),
              message: error instanceof Error ? error.message : String(error),
            },
          },
          undefined,
        );
      }
    },
  );
}
