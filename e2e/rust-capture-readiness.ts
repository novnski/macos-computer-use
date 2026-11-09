// Passive readiness for newly launched native fixtures. A depth-one observation waits for
// NSRunningApplication publication without reaching fixture content or dispatching an action.
import type { Client } from "@modelcontextprotocol/client";
import type { BackgroundApp } from "./focus-guard.js";
import {
  data,
  eventually as lifecycleEventually,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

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
 * Wait until complete plain observations of a fixture agree over a quiet interval, for a suite
 * whose subject is not window start-up. A paired read no longer refuses for macOS 27's own
 * title-bar publication (docs/features/rust-perception.md, proved by perception-fingerprint), so
 * this is not needed for that. Any other difference still refuses, and SKILL.md tells callers to
 * observe again. This helper is passive: it reads no pixels and retries no action. The paired
 * read that follows still validates its own before and after trees.
 */
export async function waitForSettledTree(
  connection: Client,
  target: { app: string; windowId?: number },
  timeoutMs = 10_000,
) {
  const started = performance.now();
  let previous: string | undefined;
  let agreeing = 0;
  let agreeingSince = 0;
  let samples = 0;
  let rows = 0;
  while (performance.now() - started < timeoutMs) {
    samples += 1;
    let signature: string | undefined;
    try {
      const reply = await connection.callTool(
        { name: "macos_observe", arguments: { ...target, format: "json" } },
        { timeout: 5_000 },
      );
      const data = (
        reply.structuredContent as
          | {
              data?: {
                elements?: unknown[];
                windows?: unknown[];
                truncated?: boolean;
                truncatedByTime?: boolean;
                appUnresponsive?: unknown;
              };
            }
          | undefined
      )?.data;
      if (
        reply.isError !== true &&
        data?.elements &&
        data.windows &&
        !data.truncated &&
        !data.truncatedByTime &&
        !data.appUnresponsive
      ) {
        rows = data.elements.length;
        signature = JSON.stringify([data.windows, data.elements]);
      }
    } catch {
      // A passive read that fails or times out only restarts the quiet interval.
    }
    const now = performance.now();
    if (signature !== undefined && signature === previous) {
      agreeing += 1;
    } else {
      agreeing = signature === undefined ? 0 : 1;
      agreeingSince = now;
    }
    previous = signature;
    if (agreeing >= 3 && now - agreeingSince >= 500) {
      return { samples, rows, settledMs: Math.round(now - started) };
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `AX tree did not settle within ${timeoutMs} ms (samples=${samples}, agreeing=${agreeing}, rows=${rows})`,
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

// The fixture's compositor receipt is necessary for capture, but its AX window
// must also be readable. Only passive observations can repeat during readiness.
export async function waitForEngineCaptureWindow(
  lab: Pick<Awaited<ReturnType<typeof setup>>, "call">,
  owner: string,
  fixture: CaptureFixture,
  title: string,
) {
  const label = `PID ${fixture.process.pid} did not publish one readable AX window ${fixture.windowId}`;
  let lastRead: unknown;
  try {
    await lifecycleEventually(
      async () => {
        const reply = await lab.call(
          {
            method: "observe",
            target: { kind: "pid", pid: fixture.process.pid },
            limit: 120,
            maxDepth: 12,
            includeBlockers: false,
            requestWebAccessibility: false,
          },
          owner,
          1_000,
        );
        if (!reply.ok) {
          lastRead = { error: reply.error };
          return false;
        }
        const observed = data<{
          app: { pid: number };
          windows: { windowId: number; title: string; onScreen: boolean }[];
          elements: { role?: string; title?: string }[];
          truncated: boolean;
          truncatedByTime: boolean;
          appUnresponsive?: unknown;
        }>(reply);
        const windowRoles = observed.elements.filter(
          (element) => element.role === "AXWindow",
        );
        lastRead = {
          pid: observed.app.pid,
          windows: observed.windows,
          axWindowTitles: windowRoles.map((window) => window.title),
          truncated: observed.truncated,
          truncatedByTime: observed.truncatedByTime,
          appUnresponsive: observed.appUnresponsive,
        };
        return (
          observed.app.pid === fixture.process.pid &&
          !observed.truncated &&
          !observed.truncatedByTime &&
          observed.appUnresponsive == null &&
          observed.windows.length === 1 &&
          observed.windows[0].windowId === fixture.windowId &&
          observed.windows[0].onScreen &&
          windowRoles.length === 1 &&
          windowRoles[0].title === title
        );
      },
      Boolean,
      label,
      5_000,
    );
  } catch (error) {
    throw new Error(`${label}: ${JSON.stringify(lastRead)}`, { cause: error });
  }
  return lastRead;
}
