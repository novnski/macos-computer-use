import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { onAgentDesk, registerAgentDeskTools } from "./agent-desk.js";
import { registerAxActionTools } from "./ax-actions.js";
import { registerBlockersTool } from "./blockers.js";
import { endBrowserTask } from "./browser.js";
import { leaseInput, registerLeaseVideoTools } from "./lease-video.js";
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
import { CuaRepl } from "./repl.js";
import { registerSystemUITools } from "./system-ui.js";
import { registerTopologyTools } from "./topology-tools.js";
import { registerWaitTool, WaitAwareWorker } from "./waits.js";

const worker = new WaitAwareWorker();
const runtime = new CuaRepl(worker);
const server = new McpServer({ name: "macos-computer-use", version: "0.1.0" });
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
    const data = await worker.request(method, args);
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
    "Exact bundle ID, app name, running PID, or absolute .app path; ambiguous matches are refused.",
  );
const observationId = z
  .string()
  .uuid()
  .describe("Fresh macos_observe ID from this server. Any action consumes it.");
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

server.registerTool(
  "js",
  {
    title: "Computer Use JavaScript",
    description:
      'Control native apps and browsers through the persistent cua API. On the first invocation or after reset, call exactly one entry point: await cua.getState(); or let app = await cua.getApp("App name");. The result supplies documentation and initial UI state. Bindings persist across calls. Use nodeRepl.write(value) for text and await nodeRepl.emitImage(bytes) for images. Read fresh UI state after acting. Background mode keeps the real pointer and foreground app available to the user.',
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
    annotations: { ...mutation, destructiveHint: false, openWorldHint: false },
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
    // First: a wait blocks the native connection that turn_ended itself needs.
    await worker.cancelWaits("turn_ended");
    await endBrowserTask();
    return invoke("turn_ended");
  },
);
server.registerTool(
  "macos_feedback",
  {
    title: "Read control feedback",
    description: "Read cursor visibility and menu-bar pause/activity state.",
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

server.registerTool(
  "macos_observe",
  {
    title: "Observe app accessibility",
    description:
      "Read a bounded accessibility tree, element actions, frames, and window IDs. includeBlockers adds macos_blockers' report with this observation's button element IDs. includeScreenshot validates the state around one fresh window capture and returns a PNG with matching observation and geometry; changes or truncation fail explicitly. text: 'ocr' adds on-device OCR lines from that capture (options in ocr, see macos_read_text) whose ids macos_click accepts as textId. Returns an observation valid for one mutation within 60 seconds. Secure values are redacted. Read again after every action.",
    inputSchema: z.object({
      app,
      limit: z.number().int().min(1).max(2000).default(500),
      depth: z.number().int().min(1).max(30).default(14),
      includeMenuBar: z
        .boolean()
        .default(false)
        .describe(
          "Include the app's menu bar in the accessibility tree. Omitted by default to keep unrelated menu content out of observations.",
        ),
      includeScreenshot: z.boolean().default(false),
      includeBlockers: z.boolean().default(false),
      windowId: z.number().int().positive().optional(),
      text: z.enum(["none", "ocr"]).default("none"),
      ocr: textOptionsSchema.optional(),
    }),
    outputSchema,
    annotations: readOnly,
  },
  async (args) => {
    const { text, ocr, ...observe } = args;
    const result = await invoke(
      text === "ocr"
        ? "read_text"
        : args.includeScreenshot
          ? "observe_with_screenshot"
          : "observe",
      text === "ocr"
        ? {
            ...observe,
            ...textOptionsSchema.parse(ocr ?? {}),
            includeObservation: true,
          }
        : observe,
    );
    if (
      result.isError ||
      !args.includeScreenshot ||
      !("data" in result.structuredContent)
    )
      return result;
    const { screenshot, ...observation } = result.structuredContent.data;
    const image = screenshot as {
      data: string;
      mimeType: "image/png";
    } & Record<string, unknown>;
    const { data, ...metadata } = image;
    const output = { ok: true, data: { ...observation, screenshot: metadata } };
    return {
      structuredContent: output,
      content: [
        { type: "text" as const, text: JSON.stringify(output) },
        { type: "image" as const, data, mimeType: image.mimeType },
      ],
    };
  },
);

const startPlacement = z
  .enum(["agent_display", "none"])
  .default("agent_display")
  .describe(
    "agent_display moves each new window to a display other than the user's focus display; none leaves windows where they open.",
  );
registerTextTools(server, { invoke, app, outputSchema, annotations: readOnly });
registerBlockersTool(server, invoke, {
  app,
  outputSchema,
  annotations: readOnly,
});
registerWaitTool(server, worker);

for (const [name, method, description] of [
  [
    "macos_start_app",
    "start_app",
    "Launch an installed app by bundle ID or absolute path without requesting foreground activation. With several displays, the app's new windows move to the agent display (not the user's focus display; see macos_layout); placement 'none' keeps them where they open.",
  ],
  [
    "macos_activate_app",
    "activate_app",
    "Explicitly bring one running app to the foreground. Changes focus. Observe again before acting. Refused with foreground_blocked_by_policy unless the user's foreground policy allows it (default never).",
  ],
] as const) {
  server.registerTool(
    name,
    {
      title: name,
      description,
      inputSchema:
        method === "start_app"
          ? z.object({ app, onAgentDesk, placement: startPlacement })
          : z.object({ app }),
      outputSchema,
      annotations: mutation,
    },
    (args) => invoke(method, args),
  );
}
registerAgentDeskTools(server, invoke, outputSchema);

const actionDescription =
  "Dispatch one native action. This consumes the observation; success means dispatched, not verified. Call macos_observe to verify. Never blindly replay after errors or timeout.";
const delivery = z
  .enum(["background", "foreground"])
  .default("background")
  .describe(
    "Background sends input to the target PID without raising it or moving the real pointer. Foreground requires explicit activation first.",
  );
// Coordinate pointer overrides; auto picks per app type (docs/features/chromium-input.md).
const pointerRoute = z
  .enum(["auto", "pid", "skylight", "skylight_primer"])
  .default("auto")
  .describe(
    "Coordinate pointer route. auto selects per app type (Chromium/Electron or AppKit); explicit values are diagnostic overrides.",
  );
const backgroundModifier = z
  .enum(["auto", "command", "none"])
  .default("auto")
  .describe(
    "Whether a background coordinate click carries ⌘. auto selects per app type; ⌘ changes click meaning in many apps.",
  );
server.registerTool(
  "macos_click",
  {
    title: "Click observed control",
    description: `${actionDescription} Element clicks use AXPress; coordinate clicks support targeted background delivery.`,
    inputSchema: z
      .object({
        observationId,
        delivery,
        ...leaseInput,
        elementId: elementId.optional(),
        textId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(textIdDescription),
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        button: z.enum(["left", "right", "middle"]).default("left"),
        count: z.number().int().min(1).max(3).default(1),
        key: z.string().optional(),
        durationMs: z.number().int().min(0).max(120000).optional(),
        pointerRoute,
        backgroundModifier,
        target: focusedTarget,
      })
      .refine(
        (v) =>
          v.target !== undefined ||
          v.elementId !== undefined ||
          v.textId !== undefined ||
          (v.x !== undefined && v.y !== undefined),
        "Supply elementId, textId, x and y, or target focused",
      ),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...args, operation: "click" }),
);

server.registerTool(
  "macos_set_value",
  {
    title: "Set observed field value",
    description: `${actionDescription} Replace an accessible field's value through AX.`,
    inputSchema: z.object({
      observationId,
      elementId,
      text: z.string().max(100000),
    }),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...args, operation: "set_value" }),
);

server.registerTool(
  "macos_type_text",
  {
    title: "Type into focused app",
    description: `${actionDescription} Insert Unicode text into the target app's focused field. Supports targeted background delivery and does not use the clipboard.`,
    inputSchema: z.object({
      observationId,
      delivery,
      ...leaseInput,
      text: z.string().min(1).max(100000),
      ...typeTextOptions,
    }),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...args, operation: "type_text" }),
);

server.registerTool(
  "macos_press_key",
  {
    title: "Press key or shortcut",
    description: `${actionDescription} Supports targeted background delivery. Keys include letters, digits, enter, tab, escape, arrows, home/end, pageup/pagedown; modifiers use cmd+shift+a syntax.`,
    inputSchema: z.object({
      observationId,
      delivery,
      ...leaseInput,
      key: z.string().min(1).max(100),
      durationMs: z.number().int().min(0).max(120000).optional(),
      target: focusedTarget,
    }),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...args, operation: "press_key" }),
);

server.registerTool(
  "macos_secondary_action",
  {
    title: "Perform observed AX action",
    description: `${actionDescription} Use an exact action listed for the element, such as AXShowMenu or AXIncrement.`,
    inputSchema: z.object({
      observationId,
      elementId,
      action: z.string().min(1).max(100),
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
      elementId,
      text: z.string().min(1).max(100000),
      prefix: z.string().max(10000).optional(),
      suffix: z.string().max(10000).optional(),
      selection: z
        .enum(["text", "cursor_before", "cursor_after"])
        .default("text"),
    }),
    outputSchema,
    annotations: mutation,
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
        delivery,
        ...leaseInput,
        elementId: elementId.optional(),
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().min(1).max(3000).default(300),
      })
      .refine(
        (v) =>
          v.elementId !== undefined || (v.x !== undefined && v.y !== undefined),
        "Supply elementId or x and y",
      ),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...args, operation: "scroll" }),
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
        delivery,
        ...leaseInput,
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        to_x: z.number().finite().optional(),
        to_y: z.number().finite().optional(),
        points: dragPoints,
        pointerRoute,
        backgroundModifier,
      })
      .refine(...dragRefinement),
    outputSchema,
    annotations: mutation,
  },
  (args) => invoke("act", { ...dragArgs(args), operation: "drag" }),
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
    title: "Capture one app window",
    description:
      "Capture a PNG of one exact app window. Choose windowId from macos_observe if multiple windows exist. Requires Screen Recording permission. Returns native MCP image content.",
    inputSchema: z.object({
      app,
      windowId: z.number().int().positive().optional(),
    }),
    annotations: readOnly,
  },
  async (args) => {
    const result = await invoke("screenshot", args);
    if (result.isError || !("data" in result.structuredContent)) return result;
    const { data, mimeType, windowId } = result.structuredContent.data;
    if (typeof data !== "string" || mimeType !== "image/png") return result;
    return {
      content: [
        { type: "image" as const, data, mimeType },
        { type: "text" as const, text: JSON.stringify({ windowId }) },
      ],
    };
  },
);

registerTopologyTools(server, invoke, {
  outputSchema,
  app,
  readOnly,
  mutation,
});
registerLeaseVideoTools(server, invoke);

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
await server.connect(new StdioServerTransport());
