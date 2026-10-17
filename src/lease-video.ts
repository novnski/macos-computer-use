import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryArg, summaryInput } from "./activity.js";

/** Explicit foreground lease options shared by the direct action tools and `cua`. */
export const leaseInput = {
  foreground: z
    .literal("lease")
    .optional()
    .describe(
      "Opt-in foreground lease for this one action, only after background delivery was refused (e.g. shortcut_requires_foreground): waits for an idle user, raises the app, acts, restores the previous app, window, focus and pointer. User input aborts it. Refused with foreground_blocked_by_policy unless the user's foreground policy allows it.",
    ),
  leaseIdleMs: z
    .number()
    .int()
    .min(250)
    .max(60000)
    .optional()
    .describe("User idle time before a lease, default 2000."),
  leaseTimeoutMs: z
    .number()
    .int()
    .min(0)
    .max(30000)
    .optional()
    .describe("Longest wait for the user to become idle, default 15000."),
};
export type LeaseOptions = {
  foreground?: "lease";
  leaseIdleMs?: number;
  leaseTimeoutMs?: number;
};
export type LeaseReport = {
  activated: boolean;
  reason?: string;
  restored?: Record<string, string>;
  timings?: Record<string, number>;
} & Record<string, unknown>;

/** Native lease arguments from cua options; nothing unless the caller asked for a lease. */
export function leaseArgs(options: LeaseOptions = {}): Record<string, unknown> {
  if (options.foreground === undefined) return {};
  if (options.foreground !== "lease")
    throw new TypeError('foreground accepts only "lease"');
  return {
    foreground: "lease",
    leaseIdleMs: options.leaseIdleMs,
    leaseTimeoutMs: options.leaseTimeoutMs,
  };
}

export type RecordOptions = {
  windowId?: number;
  recordingId?: string;
  directory?: string;
  maxDurationMs?: number;
  maxBytes?: number;
  fps?: number;
  engine?: "auto" | "recording_output" | "asset_writer";
};
/** The worker runs elsewhere: resolve the output directory against this process's directory. */
export function recordArgs(
  action: "start" | "stop" | "status",
  app: string | undefined,
  options: RecordOptions = {},
): Record<string, unknown> {
  if (!["start", "stop", "status"].includes(action))
    throw new TypeError("record action must be start, stop or status");
  if (action !== "start") return { action, recordingId: options.recordingId };
  return {
    ...options,
    action,
    app,
    directory: resolve(
      process.cwd(),
      options.directory ?? "artifacts/recordings",
    ),
  };
}

export const leaseVideoDocumentation = `Foreground policy: the user decides whether apps may come to the front (macos_permissions foregroundPolicy: never by default, when_idle or always). activate(), formatted paste or shortcuts in front and leases fail with foreground_blocked_by_policy when it does not allow them; prefer background delivery and never try to work around it.
Foreground lease: pass {foreground:"lease"} to click, drag, scroll, typeText, pressKey or paste only after background delivery was refused. It waits for the user to be idle, activates the app for that one action, restores the previous app, window, focus and pointer; await app.getLastLease() returns its report. User input aborts it; never retry a lease automatically.
Session video: await app.record("start", {windowId?, maxDurationMs?, fps?, engine?, directory?}) records one window to an .mp4 (default artifacts/recordings/); app.record("stop", {recordingId?}) finalizes it; app.record("status"). Recordings stop on turn end, Stop and per-app Stop.`;

type Invoke = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<CallToolResult>;
const outputSchema = z.object({
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

export function registerLeaseVideoTools(server: McpServer, invoke: Invoke) {
  server.registerTool(
    "macos_record",
    {
      title: "Record one app window",
      description:
        "Record one exact app window to an .mp4 with ScreenCaptureKit (start), finalize it (stop), or list this session's recordings and engines (status). Requires Screen Recording permission. Bounded by maxDurationMs (default 300000) and maxBytes (default 512 MiB); stops on turn_ended, menu-bar Stop or per-app Stop. The file is renamed from .partial.mp4 to .mp4 only when complete.",
      inputSchema: z.object({
        action: z.enum(["start", "stop", "status"]),
        app: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("Required for start: exact bundle ID, name, PID or path."),
        windowId: z.number().int().positive().optional(),
        recordingId: z
          .string()
          .max(64)
          .optional()
          .describe("For stop: one recording; omit to stop all of yours."),
        directory: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe(
            "Output directory, resolved against the MCP server's working directory. Default artifacts/recordings.",
          ),
        maxDurationMs: z.number().int().min(500).max(1800000).optional(),
        maxBytes: z
          .number()
          .int()
          .min(65536)
          .max(4 * 1024 * 1024 * 1024)
          .optional(),
        fps: z.number().int().min(1).max(30).optional(),
        engine: z
          .enum(["auto", "recording_output", "asset_writer"])
          .optional()
          .describe(
            "auto and asset_writer use AVAssetWriter, which fills secure text fields in every frame; recording_output is refused (it cannot).",
          ),
        ...summaryInput,
      }),
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ action, app, summary, ...options }) =>
      withRecordingLinks(
        await invoke("record", {
          ...recordArgs(action, app, options),
          ...summaryArg({ summary }),
        }),
      ),
  );
}

/**
 * Finished recordings as resource links to their files (docs/features/protocol.md, item 14). The
 * file is not served through resources/read; the link names the path, type and size.
 */
function withRecordingLinks(result: CallToolResult): CallToolResult {
  const data = (result.structuredContent as { data?: Record<string, unknown> })
    ?.data;
  const rows = [
    data?.recording,
    ...((data?.recordings as unknown[] | undefined) ?? []),
  ] as { state?: string; path?: string; bytes?: number }[];
  const links = rows
    .filter((row) => row?.state === "finished" && typeof row.path === "string")
    .map((row) => ({
      type: "resource_link" as const,
      uri: pathToFileURL(row.path as string).href,
      name: basename(row.path as string),
      mimeType: "video/mp4",
      ...(typeof row.bytes === "number" ? { size: row.bytes } : {}),
    }));
  return links.length
    ? { ...result, content: [...result.content, ...links] }
    : result;
}
