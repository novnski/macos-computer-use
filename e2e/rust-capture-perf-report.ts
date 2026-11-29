import { offlineNative } from "../eval/lib/offline-native.js";
import { type Result, roles } from "./rust-capture-perf-protocol.js";

/**
 * The report.md of one capture performance result, rendered by `mcu-dev capture-report`.
 * The result and its VM record go as this runtime's own JSON.stringify text, so property order
 * and number text reach the renderer exactly as JavaScript wrote them.
 */
export function capturePerfReport(result: Result): string {
  return offlineNative<string>("capture-report", {
    roles,
    result: JSON.stringify(result),
    vm: JSON.stringify(result.vm),
  });
}
