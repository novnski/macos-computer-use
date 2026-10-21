// Shared real-MCP connection construction for the VM-only JavaScript suite.
// Construct before connecting so callers own cleanup and capture startup failures.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export function createJsConnection(
  suffix: string,
  binary: string,
  tracePath: string,
) {
  const client = new Client({ name: `rust-js-${suffix}`, version: "1" });
  const transport = new StdioClientTransport({
    command: binary,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "0",
      MACOS_COMPUTER_USE_TRACE_FILE: tracePath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  return { client, transport, tracePath, stderr: () => stderr };
}

export type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
export const resultText = (result: ToolResult) =>
  result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
