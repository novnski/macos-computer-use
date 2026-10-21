import type { Client } from "@modelcontextprotocol/client";

export function captureWindow(
  connection: Client,
  app: string,
  windowId?: number,
  signal?: AbortSignal,
) {
  return connection.callTool(
    {
      name: "mcu_rust_screenshot",
      arguments: {
        app,
        ...(windowId === undefined ? {} : { window_id: windowId }),
      },
    },
    { timeout: 15_000, signal },
  );
}
