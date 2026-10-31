import type { RustDocumentRuntime } from "./rust-browser-frame-types";
import { recordBrowserAction } from "./rust-browser-services";
import type { Reply } from "./rust-browser-types";
export async function recordRustBrowserAction(
  tabId: number,
  kind: string,
  result: Reply,
  runtime?: RustDocumentRuntime,
) {
  if (!result.ok) return;
  let point = result.data?.targetPoint as { x: number; y: number } | undefined;
  const box = result.data?.target as
    | { x: number; y: number; width: number; height: number }
    | undefined;
  if (!point && box) {
    point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    if (runtime && runtime.frame.id !== runtime.tree.frame.id) {
      const offset = await runtime.offset().catch(() => undefined);
      point = offset
        ? { x: point.x + offset.x, y: point.y + offset.y }
        : undefined;
    }
  }
  recordBrowserAction(tabId, kind, point ?? {});
}
