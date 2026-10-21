// Passive readiness for newly launched native fixtures. A depth-one observation waits for
// NSRunningApplication publication without reaching fixture content or dispatching an action.
import type { Client } from "@modelcontextprotocol/client";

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

export async function waitForNativeTarget(connection: Client, pid: number) {
  await eventually(async () => {
    try {
      const reply = await connection.callTool(
        {
          name: "mcu_rust_observe",
          arguments: { app: String(pid), limit: 1, max_depth: 1 },
        },
        { timeout: 5_000 },
      );
      const structured = reply.structuredContent as
        | { ok?: boolean; data?: { app?: { pid?: number } } }
        | undefined;
      if (
        reply.isError !== true &&
        structured?.ok === true &&
        structured.data?.app?.pid === pid
      )
        return true;
    } catch {
      // LaunchServices publication is asynchronous; retry only this passive read.
    }
    return false;
  }, `PID ${pid} did not reach native application discovery`);
}
