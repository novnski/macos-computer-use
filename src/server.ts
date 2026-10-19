import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { withActionImage } from "./action-image.js";
import { registerActivityTool, summaryInput } from "./activity.js";
import { onAgentDesk, registerAgentDeskTools } from "./agent-desk.js";
import {
  appCommandObservationId,
  appCommandRefusal,
  registerAxActionTools,
} from "./ax-actions.js";
import { actionOptions, registerBatchTool } from "./batch.js";
import { registerBlockersTool } from "./blockers.js";
import { endBrowserTask } from "./browser.js";
import { installAppContent, registerConsentTool } from "./consent.js";
import { leaseInput, registerLeaseVideoTools } from "./lease-video.js";
import { markIdSchema, marksOptionsSchema } from "./marks.js";
import { NativeError } from "./native.js";
import {
  dragArgs,
  dragPoints,
  dragRefinement,
  focusedTarget,
  registerNativeActionTools,
  typeTextOptions,
} from "./native-actions.js";
import {
  registerTextTools,
  textIdDescription,
  textOptionsSchema,
} from "./ocr.js";
import {
  imageFields,
  type ObservedElement,
  pickImageOptions,
  presentImage,
  presentObservation,
  registerPerceptionTools,
  successorList,
  trackToolProfile,
  withoutImageOptions,
} from "./perception.js";
import { currentProgress, installProgress } from "./progress.js";
import { CuaRepl } from "./repl.js";
import { trackResultShape } from "./result-shape.js";
import { registerStructuredActionTools } from "./structured-actions.js";
import { registerSystemUITools } from "./system-ui.js";
import { registerTeachTool } from "./teach.js";
import { installTimingLayer } from "./timings.js";
import { registerTopologyTools } from "./topology-tools.js";
import { serverInstructions } from "./untrusted.js";
import { registerWaitTool } from "./waits.js";
import { registerWorkflowTool, WorkflowWorker } from "./workflows.js";

// The app-content-aware worker also records native calls while a workflow recording runs
// (src/workflows.ts).
const worker = new WorkflowWorker();
const runtime = new CuaRepl(worker);
// The untrusted-data notice is sent once here and on a session's first app-string result.
const server = new McpServer(
  { name: "macos-computer-use", version: "0.1.0" },
  { instructions: serverInstructions },
);
// Before any registration: results take the shape the client can use (structuredContent and
// inline images per client), and tools outside MACOS_COMPUTER_USE_TOOL_PROFILE are removed.
// MACOS_COMPUTER_USE_TIMINGS=1 only: a timing layer between each wrapper (src/timings.ts).
installTimingLayer(server, "server", true);
trackResultShape(server);
const applyToolProfile = trackToolProfile(server);
installTimingLayer(server, "shaped");
// Installed last, so its wrapper is outermost at registration and runs inside the shaping:
// data labels apply to the raw result before it is shaped per client.
installAppContent(server);
installTimingLayer(server, "app-content");
// Progress for calls whose client passed a token (docs/features/protocol.md); the worker's step
// lines reach the reporter of the call that made the request.
installProgress(server);
installTimingLayer(server, "handler");
worker.progressSink = () => {
  const progress = currentProgress();
  if (!progress) return undefined;
  return (value) => {
    if (typeof value.done === "number" && typeof value.total === "number")
      progress.steps(
        value.done,
        value.total,
        typeof value.kind === "string" ? value.kind : undefined,
      );
    else if (typeof value.phase === "string") progress.waiting(value.phase);
  };
};
worker.clientInfo = () => server.server.getClientVersion();
const outputSchema = z.object({
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

async function invoke(method: string, args: Record<string, unknown> = {}) {
  try {
    let data = await worker.request(method, args);
    // An action's next observation lists the elements it brought up as observe's text lines.
    if (method === "act" && Array.isArray(data.elements)) {
      const { lines, total } = successorList(
        data.elements as ObservedElement[],
      );
      data.elements = lines;
      // A cut list says so (docs/features/tool-loop.md, section 15).
      if (total > lines.length) {
        data.elementsShown = lines.length;
        data.elementsTotal = total;
        data.message =
          `${data.message ?? ""} Elements: ${lines.length} of ${total} shown; observe for the rest.`.trim();
      }
    }
    // The next observation's ID leads the text: a model that reused the spent one missed it
    // after the effect and elements (round 2, dc6870aa; docs/features/tool-loop.md, 11aa).
    if (method === "act" && typeof data.observationId === "string") {
      const { dataNotice, observationId, ...rest } = data;
      data = {
        ...(dataNotice === undefined ? {} : { dataNotice }),
        observationId,
        ...rest,
      };
    }
    const output = { ok: true, data };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(output) }],
      structuredContent: output,
    };
  } catch (error) {
    const output = {
      ok: false,
      error: {
        code: error instanceof NativeError ? error.code : "server_error",
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof NativeError && error.details
          ? { details: error.details }
          : {}),
      },
    };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(output) }],
      structuredContent: output,
    };
  }
}

const app = z
  .string()
  .min(1)
  .max(1024)
  .describe(
    "Exact bundle ID, app name, PID or .app path; ambiguous matches are refused.",
  );
// A plain length check: the worker refuses unknown IDs, and a UUID pattern costs ~250 schema
// characters in every action tool.
// The refusal's text reaches the model (MacArena: observationId "x" when it had none).
const observationId = z
  .string()
  .length(
    36,
    "observationId is the 36-character ID from macos_observe, an action result or a macos_screenshot captureId. Without one, observe first; nothing was sent.",
  )
  .describe(
    "From macos_observe, an action result or a screenshot's captureId (x/y then in its pixels); single use.",
  );
// The window image after the action, paired with the next observation (tool-loop.md, section 15).
const actionScreenshot = { includeScreenshot: z.boolean().optional() };
const elementId = z
  .string()
  .min(1)
  .max(20)
  .describe("Element ID from the matching observation.");
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const mutation = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
/** Changes only what the user sees (focus, selection, scroll position, pointer); repeatable. */
const localChange = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

server.registerTool(
  "js",
  {
    title: "Computer Use JavaScript",
    description:
      'Control native apps and browsers through the persistent cua API. On the first invocation or after reset, call exactly one entry point: await cua.getState(); or let app = await cua.getApp("App name");. The result supplies documentation and initial UI state. Bindings persist across calls. Use nodeRepl.write(value) for text and await nodeRepl.emitImage(bytes) for images. Read fresh UI state after acting. Background mode keeps the real pointer and foreground app available to the user. cua also reaches every capability the server does not publish as a tool.',
    inputSchema: z.object({
      code: z.string(),
      timeout_ms: z.number().int().positive().optional(),
      title: z.string().optional(),
    }),
    annotations: mutation,
  },
  ({ code, timeout_ms }, ctx) =>
    runtime.evaluate(code, timeout_ms, ctx.mcpReq.signal),
);
server.registerTool(
  "js_reset",
  {
    title: "Reset Computer Use JavaScript",
    description:
      "Reset the persistent JavaScript runtime. Bindings are discarded. Apps and tabs remain open. The next js call initializes the cua API again.",
    inputSchema: z.object({}),
    // Resetting twice leaves the same fresh runtime (docs/features/protocol.md, item 15).
    annotations: {
      ...mutation,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => {
    return runtime.reset();
  },
);
server.registerTool(
  "turn_ended",
  {
    title: "End computer-use feedback",
    description:
      "Lifecycle cleanup: hide the virtual cursor and clear active UI feedback without closing apps or discarding JavaScript bindings.",
    inputSchema: z.object({
      hook_event_name: z.string().optional(),
      session_id: z.string().optional(),
      turn_id: z.string().optional(),
    }),
    annotations: { ...readOnly, readOnlyHint: false },
  },
  async () => {
    // The turn's waits end with it, before its feedback and temporary tabs are released.
    await worker.cancelWaits("turn_ended");
    await endBrowserTask();
    return invoke("turn_ended");
  },
);
server.registerTool(
  "macos_feedback",
  {
    title: "Read control feedback",
    description:
      "Read cursors, menu-bar pause/activity state, presence notices, keep-awake and activity timeline status.",
    inputSchema: z.object({}),
    outputSchema,
    annotations: readOnly,
  },
  () => invoke("feedback"),
);

server.registerTool(
  "macos_permissions",
  {
    title: "Inspect macOS permissions",
    description:
      "Read Accessibility, Screen Recording (passive screenAccess), Paste from Other Apps and capability status, and the user's foreground policy (foregroundPolicy: never, when_idle or always; only the user changes it from the menu-bar item). Does not prompt, capture or change permissions.",
    inputSchema: z.object({}),
    outputSchema,
    annotations: readOnly,
  },
  () => invoke("permissions"),
);
registerActivityTool(server, invoke, outputSchema);

server.registerTool(
  "macos_list_apps",
  {
    title: "List running desktop apps",
    description:
      "Discover regular macOS apps and exact identities without reading their contents. includeBackground adds accessory (menu-bar) apps and system UI processes, each with kind regular | accessory | system_ui.",
    inputSchema: z.object({
      includeBackground: z.boolean().default(false),
    }),
    outputSchema,
    annotations: readOnly,
  },
  (args) => invoke("list_apps", args),
);
registerSystemUITools(server, invoke);
registerConsentTool(server, invoke);

server.registerTool(
  "macos_observe",
  {
    title: "Observe app accessibility",
    description:
      "Read an app's accessibility tree (element ids, roles, titles, values, actions, screen-point bounds) and window IDs. Returns an observationId for one action within 60 s; each action's result carries the next one. format text (default) is one line per element, json the fields; structuredContent always has the full JSON. filter interactive keeps actionable elements. includeScreenshot adds a validated window image (image sets its size); text 'ocr' adds OCR lines whose ids macos_click takes as textId; marks adds a numbered set-of-marks image and list for apps with little accessibility (axQuality says when: rich, sparse or empty, with a route); includeBlockers adds the blocker report (sheets, alerts, protected prompts). distractions lists windows that appeared after your last action or imitate system dialogs. Secure values are redacted.",
    inputSchema: z.object({
      app,
      limit: z.number().int().min(1).max(2000).default(500),
      depth: z.number().int().min(1).max(30).default(14),
      format: z.enum(["text", "json"]).default("text"),
      filter: z.enum(["all", "interactive"]).default("all"),
      includeMenuBar: z
        .boolean()
        .default(false)
        .describe(
          "Include the app's menu bar; omitted by default to keep unrelated menu content out.",
        ),
      includeScreenshot: z.boolean().default(false),
      // Compact: the worker checks image options before capturing (invalid_input).
      image: z
        .looseObject({})
        .optional()
        .describe(
          "Size of the included screenshot, as macos_screenshot: maxLongEdge, maxPixels, scale, format png|jpeg, quality.",
        ),
      includeBlockers: z.boolean().default(false),
      windowId: z.number().int().positive().optional(),
      text: z.enum(["none", "ocr"]).default("none"),
      // Compact: the handler parses these with textOptionsSchema (macos_read_text's options).
      ocr: z
        .looseObject({})
        .optional()
        .describe(
          "OCR options: level fast|accurate, languages, languageCorrection, minConfidence, region, includeWords, structure, maxLines, maxChars, minTextHeight, timeoutMs.",
        ),
      // Compact: the handler parses these with marksOptionsSchema.
      marks: z
        .union([z.boolean(), z.looseObject({})])
        .optional()
        .describe(
          "Set-of-marks for apps with little accessibility: numbered AX, OCR and shape boxes on the window image; macos_click takes markId. true or {maxMarks, minSize, sources, annotate, level, timeoutMs}.",
        ),
    }),
    outputSchema,
    annotations: readOnly,
  },
  async (args) => {
    const { text, ocr, format, filter, marks: rawMarks, ...observe } = args;
    const marks =
      rawMarks === undefined ? undefined : marksOptionsSchema.parse(rawMarks);
    const withMarks = marks !== undefined && marks !== false;
    let result = await invoke(
      withMarks
        ? "observe_with_screenshot"
        : text === "ocr"
          ? "read_text"
          : args.includeScreenshot
            ? "observe_with_screenshot"
            : "observe",
      withMarks
        ? { ...observe, marks }
        : text === "ocr"
          ? {
              ...observe,
              ...textOptionsSchema.parse(ocr ?? {}),
              includeObservation: true,
            }
          : observe,
    );
    // An image that cannot be paired with the tree (the app changed during the capture, or the
    // read ran out of time) leaves the observation out of reach; return it without the image
    // (docs/features/tool-loop.md, section 11p).
    const failed =
      "error" in result.structuredContent
        ? result.structuredContent.error
        : undefined;
    if (
      !withMarks &&
      text !== "ocr" &&
      args.includeScreenshot &&
      result.isError &&
      (failed?.code === "observation_changed" ||
        failed?.code === "observation_incomplete" ||
        failed?.code === "window_not_found")
    ) {
      const plain = await invoke("observe", observe);
      if ("data" in plain.structuredContent) {
        plain.structuredContent.data.screenshotSkipped = {
          code: failed.code,
          message: failed.message,
        };
        result = plain;
      }
    }
    return presentObservation(result, { format, filter });
  },
);

const startPlacement = z
  .enum(["agent_display", "none"])
  .default("agent_display")
  .describe(
    "agent_display moves each new window to a display other than the user's focus display; none leaves windows where they open.",
  );
registerTextTools(server, { invoke, app, outputSchema, annotations: readOnly });
registerPerceptionTools(server, { invoke, app, outputSchema, readOnly });
registerBlockersTool(server, invoke, {
  app,
  outputSchema,
  annotations: readOnly,
});
registerWaitTool(server, worker);
registerStructuredActionTools(server, worker, outputSchema);

for (const [name, method, description] of [
  [
    "macos_start_app",
    "start_app",
    "Launch an installed app by bundle ID or absolute path without requesting foreground activation. With several displays, the app's new windows move to the agent display (not the user's focus display; cua.getLayout() in js); placement 'none' keeps them where they open.",
  ],
  [
    "macos_activate_app",
    "activate_app",
    "Bring an app to the front and leave it there (a task that ends with something to see). Changes focus; observe again after. foreground_blocked_by_policy unless the user's policy allows it (default never).",
  ],
] as const) {
  server.registerTool(
    name,
    {
      title: name,
      description,
      inputSchema:
        method === "start_app"
          ? z.object({
              app,
              open: z
                .array(z.string().min(1).max(4096))
                .min(1)
                .max(20)
                .optional()
                .describe(
                  "Files (absolute or ~ paths, file:// URLs), web pages for a browser or x-apple.systempreferences: links, opened as from Finder; nothing is activated.",
                ),
              onAgentDesk,
              placement: startPlacement,
              ...summaryInput,
            })
          : z.object({ app, ...summaryInput }),
      outputSchema,
      // Launching or raising an app adds nothing it cannot undo, and repeating it changes nothing.
      annotations: localChange,
    },
    (args) => invoke(method, args),
  );
}
registerAgentDeskTools(server, invoke, outputSchema);

// docs/features/tool-loop.md, sections 1 and 7.
const actionDescription =
  "Returns the next observationId (with new elements): act again without observing. Dispatched, not verified; never replay after an error. Known steps (click a field, type, Return): one macos_batch.";
const delivery = z
  .enum(["background", "foreground"])
  .default("background")
  .describe(
    "background: no raise, pointer untouched. foreground: the app in front for this action, then the user's app back.",
  );
// Coordinate pointer overrides; auto picks per app type (docs/features/chromium-input.md).
const pointerRoute = z
  .enum(["auto", "pid", "skylight", "skylight_primer"])
  .default("auto")
  .describe("Diagnostic; keep auto.");
const backgroundModifier = z
  .enum(["auto", "command", "none"])
  .default("auto")
  .describe("Diagnostic; keep auto.");
server.registerTool(
  "macos_click",
  {
    title: "Click observed control",
    description: `Click an element (AXPress), textId, markId or screen point x/y. ${actionDescription}`,
    inputSchema: z
      .object({
        observationId,
        ...actionOptions,
        ...actionScreenshot,
        delivery,
        ...leaseInput,
        elementId: elementId.optional(),
        textId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(textIdDescription),
        markId: markIdSchema.optional(),
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        button: z.enum(["left", "right", "middle"]).default("left"),
        count: z.number().int().min(1).max(3).default(1),
        key: z
          .string()
          .optional()
          .describe("Held keys: cmd adds, shift extends."),
        durationMs: z.number().int().min(0).max(120000).optional(),
        pointerRoute,
        backgroundModifier,
        target: focusedTarget,
        ...summaryInput,
      })
      .refine(
        (v) =>
          v.target !== undefined ||
          v.elementId !== undefined ||
          v.textId !== undefined ||
          v.markId !== undefined ||
          (v.x !== undefined && v.y !== undefined),
        "Supply elementId, textId, markId, x and y, or target focused",
      ),
    outputSchema,
    annotations: mutation,
  },
  (args) => withActionImage(invoke("act", { ...args, operation: "click" })),
);

server.registerTool(
  "macos_set_value",
  {
    title: "Set observed field value",
    description: `${actionDescription} Replace an accessible field's value through AX; a slider takes a number as text.`,
    inputSchema: z.object({
      observationId,
      ...actionOptions,
      elementId,
      text: z.string().max(100000),
      ...summaryInput,
    }),
    outputSchema,
    // The same value set twice is the same state.
    annotations: { ...mutation, idempotentHint: true },
  },
  (args) => invoke("act", { ...args, operation: "set_value" }),
);

server.registerTool(
  "macos_type_text",
  {
    title: "Type into focused app",
    description: `${actionDescription} Insert Unicode text into the target app's focused field (a trailing newline in a one-line field presses Return). Supports targeted background delivery and does not use the clipboard.`,
    inputSchema: z.object({
      observationId,
      ...actionOptions,
      ...actionScreenshot,
      delivery,
      ...leaseInput,
      text: z.string().min(1).max(100000),
      ...typeTextOptions,
      ...summaryInput,
    }),
    outputSchema,
    annotations: mutation,
  },
  (args) => withActionImage(invoke("act", { ...args, operation: "type_text" })),
);

server.registerTool(
  "macos_press_key",
  {
    title: "Press key or shortcut",
    description: `${actionDescription} Supports targeted background delivery. Keys include letters, digits, enter, tab, escape, arrows, home/end, pageup/pagedown; modifiers use cmd+shift+a syntax.`,
    inputSchema: z
      .object({
        observationId: appCommandObservationId.optional(),
        app: app
          .optional()
          .describe("Without observationId: menu shortcuts only."),
        ...actionOptions,
        ...actionScreenshot,
        delivery,
        ...leaseInput,
        key: z.string().min(1).max(100),
        durationMs: z.number().int().min(0).max(120000).optional(),
        target: focusedTarget,
        ...summaryInput,
      })
      .refine(
        (v) => v.observationId?.length === 36 || v.app !== undefined,
        appCommandRefusal,
      ),
    outputSchema,
    annotations: mutation,
  },
  (args) => withActionImage(invoke("act", { ...args, operation: "press_key" })),
);

server.registerTool(
  "macos_secondary_action",
  {
    title: "Perform observed AX action",
    description: `${actionDescription} Use an exact action listed for the element, such as AXShowMenu or AXIncrement.`,
    inputSchema: z.object({
      observationId,
      ...actionOptions,
      elementId,
      action: z.string().min(1).max(100),
      ...summaryInput,
    }),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...args, operation: "secondary_action" }),
);

server.registerTool(
  "macos_select_text",
  {
    title: "Select text in a field",
    description: `${actionDescription} Select an exact unique substring, optionally disambiguated by adjacent prefix/suffix, or place the cursor before/after it.`,
    inputSchema: z.object({
      observationId,
      ...actionOptions,
      elementId,
      text: z.string().min(1).max(100000),
      prefix: z.string().max(10000).optional(),
      suffix: z.string().max(10000).optional(),
      selection: z
        .enum(["text", "cursor_before", "cursor_after"])
        .default("text"),
      ...summaryInput,
    }),
    outputSchema,
    annotations: localChange,
  },
  (args) => invoke("act", { ...args, operation: "select_text" }),
);

server.registerTool(
  "macos_scroll",
  {
    title: "Scroll inside an app",
    description: `${actionDescription} Scroll by pixels at an observed element or coordinates, in background or foreground mode. If wheel events do not move an accessible scroll area, its scroll bar is set instead (result scroll.route).`,
    inputSchema: z
      .object({
        observationId,
        ...actionOptions,
        ...actionScreenshot,
        delivery,
        ...leaseInput,
        elementId: elementId.optional(),
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().min(1).max(3000).default(300),
        ...summaryInput,
      })
      .refine(
        (v) =>
          v.elementId !== undefined || (v.x !== undefined && v.y !== undefined),
        "Supply elementId or x and y",
      ),
    outputSchema,
    // Scrolling moves a view; it changes no content, but each call scrolls further.
    annotations: { ...localChange, idempotentHint: false },
  },
  (args) => withActionImage(invoke("act", { ...args, operation: "scroll" })),
);
registerAxActionTools(server, {
  invoke,
  outputSchema,
  app,
  observationId,
  elementId,
  mutation,
  actionDescription,
});

server.registerTool(
  "macos_drag",
  {
    title: "Drag inside an app",
    description: `${actionDescription} Drag between two screen coordinates, or along points (2-20), inside observed app windows, in background or foreground mode.`,
    inputSchema: z
      .object({
        observationId,
        ...actionOptions,
        ...actionScreenshot,
        delivery,
        ...leaseInput,
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        to_x: z.number().finite().optional(),
        to_y: z.number().finite().optional(),
        points: dragPoints,
        pointerRoute,
        backgroundModifier,
        ...summaryInput,
      })
      .refine(...dragRefinement),
    outputSchema,
    annotations: mutation,
  },
  (args) =>
    withActionImage(invoke("act", { ...dragArgs(args), operation: "drag" })),
);
registerNativeActionTools(server, {
  invoke,
  outputSchema,
  app,
  observationId,
  elementId,
  mutation,
  actionDescription,
  delivery,
  leaseInput,
  pointerRoute,
});

server.registerTool(
  "macos_screenshot",
  {
    title: "Capture an app window or a display",
    description:
      "Capture one app window (app, windowId?; default the focused, else main window, otherWindows lists the rest) or one display (displayId from cua.getLayout() in js) as an image (Screen Recording required). A window capture's captureId works as observationId for one action, with x/y in this image's pixels (no conversion). A display capture draws every app's windows except the worker's own and never-capture apps (with app rules on, only apps this session may use; apps narrows it further); everything else, including the wallpaper, is a neutral fill, and its text lists the drawn windows. Secure text fields are filled grey in every capture (redactions counts them); never-capture apps (password managers by default) are refused. Defaults fit every Claude model: 1568 px long edge, 1.15 MP, PNG; 2026 models accept maxLongEdge 2576 with maxPixels 3750000. The text block gives returned and source pixel sizes, bounds in screen points and pixelsPerPoint (screen x = bounds.x + px / pixelsPerPoint). macos_zoom reads details of this capture without capturing again.",
    inputSchema: z
      .object({
        app: app.optional(),
        windowId: z.number().int().positive().optional(),
        displayId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("A display (cua.getLayout() in js) instead of app."),
        apps: z
          .array(z.string().min(1).max(1024))
          .min(1)
          .max(50)
          .optional()
          .describe(
            "With displayId: draw only these apps' windows (bundle ID, name or PID). Never adds a window.",
          ),
        ...imageFields,
      })
      .refine(
        (v) => (v.app === undefined) !== (v.displayId === undefined),
        "Supply exactly one of app or displayId",
      )
      .refine(
        (v) => v.apps === undefined || v.displayId !== undefined,
        "apps narrows a display capture; pass displayId",
      ),
    annotations: readOnly,
  },
  async (args) => {
    const image = pickImageOptions(args);
    return presentImage(
      await invoke("screenshot", {
        ...withoutImageOptions(args),
        ...(image ? { image } : {}),
      }),
    );
  },
);

registerTopologyTools(server, invoke, {
  outputSchema,
  app,
  readOnly,
  mutation,
});
registerLeaseVideoTools(server, invoke);
registerBatchTool(server, worker);
registerWorkflowTool(server, worker);
registerTeachTool(server, (method, args) => worker.request(method, args));

server.server.onclose = () => {
  // End the browser task before the runtime (and its CDP connections) goes away, so the
  // extension can still clear page feedback. Bounded: shutdown must not hang on a browser.
  void Promise.race([
    endBrowserTask().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]).finally(() => {
    runtime.stop();
    worker.close();
  });
};
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server.close();
    // Exit even if a browser or the native worker does not answer during cleanup.
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
applyToolProfile();
await server.connect(new StdioServerTransport());
