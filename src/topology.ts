// Desktop topology and background window operations. Contract and failure modes:
// docs/features/topology.md.

type NativeCall = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
type Emit = (item: { type: "text"; text: string }) => void;
type Rect = { x: number; y: number; width: number; height: number };

export const windowOperations = [
  "get",
  "set_frame",
  "move_to_display",
  "move_to_agent_display",
  "minimize",
  "unminimize",
  "enter_full_screen",
  "exit_full_screen",
  "raise",
  "close",
] as const;
export type WindowOperation = (typeof windowOperations)[number];
export type WindowTarget = { windowId?: number };

export const topologyDocumentation = `Desktop topology: await cua.getLayout({emit?, limit?}) returns displays (global top-left points, visible frames, scale, arrangement), Spaces per display, all apps' windows (front to back, display and Space membership) and where the user works (frontmost app, focused window, pointer display), plus userFocusDisplay and agentDisplay: windows the agent opens go to the agent display (cua.computer.launch_app and getApp place new windows there). Window titles need Screen Recording.
App window methods (Accessibility, background, never activate the app or move the pointer): getWindows(), setWindowFrame({x?,y?,width?,height?}, {windowId?}), moveWindowToDisplay(displayId, {windowId?}), moveWindowToAgentDisplay({windowId?}) (a display other than the user's focus display), minimizeWindow(), unminimizeWindow(), enterFullScreen({allowSpaceSwitch: true}), exitFullScreen({allowSpaceSwitch: true}) (switch the display's Space and macOS activates the app; only when the user asked), raiseWindow(), closeWindow() (AX close button only). Each returns the read-back frame; apps may constrain sizes (matched:false). Pass {windowId} when the app has several windows. Read state again before further input.`;

function rect(value: unknown): string {
  const r = value as Rect | null | undefined;
  return r ? `${r.x},${r.y} ${r.width}x${r.height}` : "unknown";
}

/** A compact, bounded text summary; the returned object keeps every field. */
export function formatLayout(layout: Record<string, unknown>): string {
  const displays = (layout.displays ?? []) as Record<string, unknown>[];
  const windows = (layout.windows ?? []) as Record<string, unknown>[];
  const user = (layout.user ?? {}) as Record<string, unknown>;
  const spaces = (layout.spaces ?? {}) as Record<string, unknown>;
  const lines = displays.map(
    (d) =>
      `Display ${d.displayId}${d.name ? ` "${d.name}"` : ""}${d.isMain ? " main" : ""}${d.isBuiltin ? " built-in" : ""} bounds ${rect(d.bounds)} visible ${rect(d.visibleFrame)} scale ${d.scale} ${(d.arrangement as { relativeToMain?: string })?.relativeToMain ?? ""} space ${d.currentSpaceId ?? "?"}${d.currentSpaceFullScreen ? " (full screen)" : ""}`,
  );
  if (!spaces.available)
    lines.push(`Spaces unavailable: ${String(spaces.reason)}`);
  const front = user.frontmostApp as Record<string, unknown> | null;
  const focused = user.focusedWindow as Record<string, unknown> | null;
  lines.push(
    `User: ${front ? `${front.name} (${front.bundleId}, pid ${front.pid})` : "no frontmost app"}; focused window ${focused ? `${focused.windowId} on display ${focused.displayId}` : "unknown"}; pointer on display ${user.pointerDisplayId ?? "none"}`,
  );
  const visible = windows.filter((w) => w.onScreen).slice(0, 25);
  for (const w of visible)
    lines.push(
      `  [${w.windowId}] ${w.owner}${typeof w.title === "string" && w.title ? ` "${w.title.slice(0, 80)}"` : ""} ${rect(w.bounds)} display ${w.displayId ?? "none"} z ${w.zIndex}`,
    );
  const placement = (layout.placement ?? {}) as Record<string, unknown>;
  lines.push(
    `Placement: user focus display ${layout.userFocusDisplay ?? "unknown"} (${placement.userFocusSource ?? "?"}); agent display ${layout.agentDisplay ?? "none"} (${placement.reason ?? "?"})`,
  );
  const count = layout.windowCount as Record<string, number> | undefined;
  lines.push(
    `${count?.returned ?? windows.length} of ${count?.total ?? windows.length} windows returned (${count?.onScreen ?? visible.length} on screen)${layout.truncated ? ", truncated" : ""}${layout.titlesAvailable ? "" : "; titles need Screen Recording"}.`,
  );
  return lines.join("\n");
}

export async function getLayout(
  native: NativeCall,
  emit: Emit,
  options: { emit?: boolean; limit?: number } = {},
) {
  const layout = await native("desktop_layout", { limit: options.limit });
  if (options.emit !== false)
    emit({ type: "text", text: formatLayout(layout) });
  return layout;
}

export function windowRequest(
  identity: string,
  operation: WindowOperation,
  args: Record<string, unknown> = {},
  target: WindowTarget = {},
): Record<string, unknown> {
  if (target.windowId !== undefined && !Number.isInteger(target.windowId))
    throw new TypeError("windowId must be an integer window ID");
  for (const key of ["x", "y", "width", "height", "displayId"])
    if (args[key] !== undefined && !Number.isFinite(args[key]))
      throw new TypeError(`${key} must be a finite number`);
  return { app: identity, operation, ...args, windowId: target.windowId };
}
