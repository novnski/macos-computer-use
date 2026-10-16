import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

const rect = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

/** Recognition options shared by macos_read_text and macos_observe({ text: "ocr" }). */
export const textOptions = {
  level: z
    .enum(["fast", "accurate"])
    .default("accurate")
    .describe("Vision recognition level. fast supports fewer languages."),
  languages: z
    .array(z.string().min(1).max(32))
    .max(16)
    .optional()
    .describe('Hints such as "en-US"; omitted detects automatically.'),
  languageCorrection: z
    .boolean()
    .default(true)
    .describe("Disable for codes, IDs and other non-dictionary text."),
  minConfidence: z.number().min(0).max(1).default(0),
  region: rect.optional().describe("Crop to this screen-point rectangle."),
  includeWords: z
    .boolean()
    .default(false)
    .describe("Also return word boxes with ids <lineId>.<n>."),
  structure: z
    .boolean()
    .default(false)
    .describe("macOS 26+: paragraphs, lists and tables."),
  maxLines: z.number().int().min(1).max(2000).default(300),
  maxChars: z.number().int().min(1).max(200000).default(20000),
  minTextHeight: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe("Ignore text shorter than this many points."),
  timeoutMs: z.number().int().min(100).max(60000).default(45000),
};

export const textOptionsSchema = z.object(textOptions);

export const textIdDescription =
  "Line or word id from macos_read_text or macos_observe text 'ocr' with the same observationId; clicks its centre if the window geometry is unchanged.";

type Invoke = (
  method: string,
  args: Record<string, unknown>,
) => Promise<{
  isError?: boolean;
  content: { type: "text"; text: string }[];
  structuredContent: {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
}>;

export function registerTextTools(
  server: McpServer,
  shared: {
    invoke: Invoke;
    app: z.ZodType<string>;
    outputSchema: z.ZodType;
    annotations: Record<string, boolean>;
  },
) {
  server.registerTool(
    "macos_read_text",
    {
      title: "Read text in an app window (on-device OCR)",
      description:
        "On-device Vision OCR of one app window, for canvas apps, remote desktops, PDFs and images without accessibility text. Uses the validated capture of macos_observe includeScreenshot and returns lines with confidence and screen-point bounds plus an observationId; pass it with a line's textId to macos_click. No pixels are returned; nothing leaves the Mac. OCR can misread: verify with a fresh read.",
      inputSchema: z.object({
        app: shared.app,
        windowId: z.number().int().positive().optional(),
        ...textOptions,
      }),
      outputSchema: shared.outputSchema,
      annotations: shared.annotations,
    },
    (args) => shared.invoke("read_text", args),
  );
}
