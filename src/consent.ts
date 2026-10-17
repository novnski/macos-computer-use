// Legacy module/tool names remain for compatibility. Approval belongs to the MCP host; this
// module only labels app-derived data and exposes read-only status. It never elicits approval.
import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { NativeError } from "./native.js";
import { labelResult, readsAppContent } from "./untrusted.js";
import { WaitAwareWorker } from "./waits.js";

type CallContext = { tool: string; readApps: boolean };
const calls = new AsyncLocalStorage<CallContext>();
const activeJs: CallContext[] = [];

export class AppContentWorker extends WaitAwareWorker {
  override async request(
    method: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (method === "consent_wait" || method === "consent_answer")
      throw new NativeError(
        "consent_not_supported",
        "Approval is owned by the MCP host; this server has no app-approval prompts or grants.",
      );
    // Retired approval arguments cannot claim authorization or turn an old gate back on.
    const clean = Object.fromEntries(
      Object.entries(args).filter(([key]) => !key.startsWith("consent")),
    );
    const store = calls.getStore();
    const context =
      store && (store.tool !== "js" || activeJs.includes(store))
        ? store
        : activeJs[0];
    if (context && readsAppContent(method)) context.readApps = true;
    return super.request(method, clean, signal);
  }
}

/** Apply untrusted-data labels inside result shaping; no approval policy is inferred. */
export function installAppContent(server: McpServer) {
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  (server as unknown as { registerTool: unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) =>
    register(name, config, async (...args: unknown[]) => {
      const context: CallContext = { tool: name, readApps: false };
      if (name === "js") activeJs.push(context);
      try {
        const result = await calls.run(context, () => handler(...args));
        return labelResult(name, result, context.readApps);
      } finally {
        const index = activeJs.indexOf(context);
        if (index >= 0) activeJs.splice(index, 1);
      }
    });
}

export function registerConsentTool(
  server: McpServer,
  invoke: (method: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  server.registerTool(
    "macos_consent",
    {
      title: "Read approval and privacy status",
      description:
        "Read-only compatibility status. Tool approvals belong to the MCP host; its Ask/Auto/Full Access mode is not known to this server. Reports explicit user blocklists, capture exclusions and Stop state. No app-approval prompts, tiers or session grants. classify optionally reports app categories and capture exclusions, without assigning permissions.",
      inputSchema: z.object({
        classify: z.array(z.string().min(1).max(255)).max(50).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invoke("consent", args) as never,
  );
}
