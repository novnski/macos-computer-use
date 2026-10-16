// Blocking modal UI reports (see docs/features/blockers.md). Detection is native and read-only.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

export type BlockerKind =
  | "app_sheet"
  | "app_alert"
  | "app_dialog"
  | "app_modal_window"
  | "system_security"
  | "system_permission"
  | "system_gatekeeper"
  | "system_alert"
  | "other_process_modal";

export type Blocker = {
  kind: BlockerKind;
  scope: "window" | "app" | "system" | "visual" | "none";
  ownerBundleId: string;
  ownerPid: number;
  ownerName: string;
  windowId: number | null;
  parentWindowId?: number;
  title: string;
  message: string;
  buttons: string[];
  buttonElementIds?: string[];
  defaultButton?: string;
  cancelButton?: string;
  blocksTarget: boolean;
  agentMayDismiss: boolean;
  protected: boolean;
  reason: string;
  style?: "alert" | "panel" | "custom";
  bounds?: { x: number; y: number; width: number; height: number };
  remoteService?: { pid: number; bundleId: string };
  hasSecureField?: boolean;
};

export type BlockerReport = {
  target: { pid: number; bundleId: string; name: string } | null;
  blockers: Blocker[];
  blocked: boolean;
  checkedAt: string;
  windowNamesReadable: boolean;
};

/** One line per blocker; security and permission UI is labelled as user-only. */
export function formatBlockers(report: BlockerReport): string {
  const name = report.target?.name ?? "system";
  if (!report.blockers.length) return `No blocking UI for ${name}.`;
  const lines = report.blockers.map((item) => {
    const title = item.title ? ` ${JSON.stringify(item.title)}` : "";
    const buttons = item.buttons.length
      ? ` buttons=${item.buttons.map((button) => JSON.stringify(button)).join(",")}`
      : "";
    const ids = item.buttonElementIds?.length
      ? ` elementIds=${item.buttonElementIds.join(",")}`
      : "";
    const owner = `${item.ownerName || item.ownerBundleId} pid=${item.ownerPid}`;
    const note = item.agentMayDismiss
      ? ""
      : " [security/permission UI: never act on it; ask the user]";
    return `- ${item.kind}${title} (${owner}, window=${item.windowId ?? "?"}) blocksTarget=${item.blocksTarget}${buttons}${ids}${item.message ? ` message=${JSON.stringify(item.message)}` : ""}${note}`;
  });
  return `Blocking UI for ${name}${report.blocked ? " (target is blocked)" : ""}:\n${lines.join("\n")}`;
}

type Invoke = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<CallToolResult>;

export function registerBlockersTool(
  server: McpServer,
  invoke: Invoke,
  options: {
    app: z.ZodType<string>;
    outputSchema: z.ZodType;
    annotations: Record<string, boolean>;
  },
) {
  server.registerTool(
    "desktop_blockers",
    {
      title: "Report blocking modal UI",
      description:
        "Read-only: list sheets, alerts, modal dialogs/windows and system security, permission or Gatekeeper dialogs that block an app (or, without app, system dialogs on screen). Each entry has kind, owner, windowId, title, bounded message text, button titles, blocksTarget and agentMayDismiss. Never act on entries with agentMayDismiss false; ask the user. Does not raise, focus or capture anything.",
      inputSchema: z.object({ app: options.app.optional() }),
      outputSchema: options.outputSchema,
      annotations: options.annotations,
    },
    (args) => invoke("blockers", args),
  );
}
