import assert from "node:assert/strict";
import type { Snapshot } from "./rust-system-lifecycle-helpers.js";

export function assertNativeSystemSupport(topology: Snapshot) {
  assert(topology.displays.length > 0);
  assert.equal(topology.observationId, null);
  for (const unsupported of [
    "system_ui",
    "menu_extras",
    "notifications",
    "dock",
    "discard_changes",
    "force_quit",
    "document_open",
    "app_reopen",
  ])
    assert(topology.unsupported.includes(unsupported));
  for (const supported of [
    "window_close",
    "window_minimize",
    "window_fullscreen",
  ])
    assert(!topology.unsupported.includes(supported));
}
