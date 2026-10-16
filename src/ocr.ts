import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

const rect = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

/** Recognition options shared by desktop_read_text and desktop_observe({ text: "ocr" }). */
export const textOptions = {
  level: z
    .enum(["fast", "accurate"])
    .default("accurate")
    .describe("Vision recognition level. fast supports fewer languages."),
  languages: z
    .array(z.string().min(1).max(32))
    .max(16)
    .optional()
    .describe(
      'Language hints such as "en-US" or "de"; omitted detects automatically (accurate). Unsupported hints are refused with the supported list.',
    ),
  languageCorrection: z
    .boolean()
    .default(true)
    .describe("Disable for codes, IDs and other non-dictionary text."),
  minConfidence: z.number().min(0).max(1).default(0),
  region: rect
    .optional()
    .describe(
      "Crop to this rectangle in screen points (the desktop_click space) inside the window.",
    ),
  includeWords: z
    .boolean()
    .default(false)
    .describe("Also return word boxes with clickable ids <lineId>.<n>."),
  structure: z
    .boolean()
    .default(false)
    .describe(
      "macOS 26+: paragraphs, lists and tables via RecognizeDocumentsRequest; otherwise reported unavailable with flat lines.",
    ),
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
  "Text id (t…, or t….n for a word) from desktop_read_text or desktop_observe text:'ocr' with the same observationId; clicks the centre of that recognized text after checking the window geometry is unchanged.";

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
    "desktop_read_text",
    {
      title: "Read text in an app window (on-device OCR)",
      description:
        "Recognize text in one app window with on-device Vision OCR, for canvas apps, remote desktops, PDFs and images that expose no accessibility text. Uses the same validated window capture as desktop_observe includeScreenshot (Screen Recording and Accessibility required) and returns lines with confidence and bounds in screen points (the desktop_click x/y space), plus an observationId. Pass that observationId with a line's textId to desktop_click. No pixels are returned and nothing leaves the Mac. OCR can misread: verify effects with a fresh read.",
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
