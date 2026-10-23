// Passive readiness for newly launched native fixtures. A depth-one observation waits for
// NSRunningApplication publication without reaching fixture content or dispatching an action.
import type { Client } from "@modelcontextprotocol/client";
import type { BackgroundApp } from "./focus-guard.js";

export type CaptureFixture = {
  process: BackgroundApp;
  bundle: string;
  state: string;
  windowId: number;
  overlappingWindowId: number;
  accessibleWindowCount: number;
};

export async function eventually(
  check: () => Promise<boolean>,
  message: string,
) {
  const deadline = performance.now() + 3_000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error(message);
}

export async function waitForNativeTarget(
  connection: Client,
  pid: number,
  requireWindow = false,
) {
  await eventually(
    async () => {
      try {
        const reply = await connection.callTool(
          {
            name: "mcu_rust_observe",
            arguments: { app: String(pid), limit: 1, max_depth: 1 },
          },
          { timeout: 5_000 },
        );
        const structured = reply.structuredContent as
          | {
              ok?: boolean;
              data?: {
                app?: { pid?: number };
                windows?: { windowId?: number }[];
              };
            }
          | undefined;
        if (
          reply.isError !== true &&
          structured?.ok === true &&
          structured.data?.app?.pid === pid &&
          (!requireWindow ||
            structured.data.windows?.some(
              (window) => (window.windowId ?? 0) > 0,
            ) === true)
        )
          return true;
      } catch {
        // LaunchServices publication is asynchronous; retry only this passive read.
      }
      return false;
    },
    `PID ${pid} did not reach native ${requireWindow ? "window" : "application"} discovery`,
  );
}

/**
 * Wait until a newly launched fixture has published a complete AX tree. LaunchServices and
 * compositor presence alone do not make privacy-critical roles and geometry readable. This
 * helper is passive: it never calls a capture tool or retries an uncertain action.
 */
export async function waitForNativeCaptureTree(
  connection: Client,
  pid: number,
  secureIdentifier?: string,
) {
  await eventually(async () => {
    try {
      const reply = await connection.callTool(
        {
          name: "mcu_rust_observe",
          arguments: { app: String(pid), limit: 300, max_depth: 24 },
        },
        { timeout: 5_000 },
      );
      const output = reply.structuredContent as
        | {
            ok?: boolean;
            data?: {
              app?: { pid?: number };
              truncated?: boolean;
              appUnresponsive?: unknown;
              elements?: {
                role?: string;
                identifier?: string;
                bounds?: {
                  x?: number;
                  y?: number;
                  width?: number;
                  height?: number;
                };
              }[];
            };
          }
        | undefined;
      const data = output?.data;
      const elements = data?.elements ?? [];
      const readable = (bounds: (typeof elements)[number]["bounds"]) =>
        bounds !== undefined &&
        [bounds.x, bounds.y, bounds.width, bounds.height].every(
          (value) => typeof value === "number" && Number.isFinite(value),
        ) &&
        (bounds.width ?? 0) > 0 &&
        (bounds.height ?? 0) > 0;
      return (
        reply.isError !== true &&
        output?.ok === true &&
        data?.app?.pid === pid &&
        data.truncated === false &&
        data.appUnresponsive == null &&
        elements.some(
          (element) => element.role === "AXWindow" && readable(element.bounds),
        ) &&
        (secureIdentifier === undefined ||
          elements.some(
            (element) =>
              element.identifier === secureIdentifier &&
              readable(element.bounds),
          ))
      );
    } catch {
      // Fixture AX publication is asynchronous; retry only this passive observation.
      return false;
    }
  }, `PID ${pid} did not publish a complete privacy-readable AX tree`);
}
