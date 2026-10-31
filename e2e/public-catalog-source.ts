// Catalog-only discovery. No tool is invoked and the child is killed without UI cleanup.
// This avoids starting the worker or touching an existing browser task on the host.
import { resolve } from "node:path";

export async function legacyPublicCatalog(root: string) {
  const child = Bun.spawn(["bun", resolve(root, "src/server.ts")], {
    cwd: root,
    env: {
      ...process.env,
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on",
      MACOS_COMPUTER_USE_IMAGE_OUTPUT: "inline",
      MACOS_COMPUTER_USE_APP_PATH: "/catalog-discovery-never-launch.app",
      MACOS_COMPUTER_USE_SOCKET_PATH: "/catalog-discovery-never-connect.sock",
      MACOS_COMPUTER_USE_NODE_PATH: "/catalog-discovery-never-launch-node",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let pending = "";
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10000);
  try {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "catalog-source", version: "1" } } })}\n`,
    );
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("catalog child closed before tools/list");
      pending += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const end = pending.indexOf("\n");
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        const message = JSON.parse(line);
        if (message.id === 1) {
          if (message.error) throw new Error(JSON.stringify(message.error));
          child.stdin.write(
            '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
          );
          child.stdin.write(
            '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n',
          );
        } else if (message.id === 2) {
          if (message.error) throw new Error(JSON.stringify(message.error));
          return message.result.tools as Record<string, unknown>[];
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
  }
}
