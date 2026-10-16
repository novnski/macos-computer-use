import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { NativeError } from "./native.js";
import { labelResult, readsAppContent } from "./untrusted.js";
import { WaitAwareWorker } from "./waits.js";

/**
 * Server side of per-app consent (docs/features/consent.md). The worker decides; this layer
 * forwards the worker's prompt to the MCP client through elicitation when the client supports it,
 * waits for whichever answer comes first, and keeps the prompt's nonce in this process: `js` cells
 * and tool results never see it, and callers cannot pass consent arguments of their own.
 */
type CallContext = {
  callId: string;
  tool: string;
  ctx?: ServerContext;
  readApps: boolean;
};
type Pending = {
  requestId: string;
  nonce: string;
  app: { name: string; bundleId?: string; key: string };
  operation: string;
  category: string;
  tier: string;
  client: string;
  sentinel?: string;
  expiresInMs: number;
  elicitation: boolean;
  choices: string[];
};
type Runtime = { suspendTimeout(): () => void };

const calls = new AsyncLocalStorage<CallContext>();
/** js calls in order; a running cell's native requests arrive outside its async context. */
const activeJs: CallContext[] = [];
/** Methods the worker never gates (inventories, status, lifecycle): sent unchanged. */
const ungated = new Set([
  "permissions",
  "capabilities",
  "feedback",
  "shutdown_if_idle",
  "turn_ended",
  "list_apps",
  "request_permissions",
  "clipboard",
  "browser_activity",
  "macos_layout",
  "notifications",
  "dock_items",
  "focus_guard",
  "wait_cancel",
  "consent",
  "shortcuts",
  "app_actions",
  "structured_cancel",
]);
const decisions = ["allow_once", "allow_session", "deny"] as const;

export class ConsentAwareWorker extends WaitAwareWorker {
  server?: McpServer;
  runtime?: Runtime;
  /** Pending prompts this server elicited, for macos_consent and tests. */
  readonly elicitations: {
    requestId: string;
    action: string;
    decision?: string;
    at: string;
  }[] = [];

  override async request(
    method: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (method === "consent_wait" || method === "consent_answer")
      throw new NativeError(
        "consent_not_writable",
        "Consent prompts are answered by the user, not through this server.",
      );
    const clean = Object.fromEntries(
      Object.entries(args).filter(([key]) => !key.startsWith("consent")),
    );
    // The runtime's IPC channel keeps the async context of the js call that started it, so a
    // finished js call's context means "the running cell" (FIFO: the first active js call).
    const store = calls.getStore();
    const context =
      store && (store.tool !== "js" || activeJs.includes(store))
        ? store
        : activeJs[0];
    if (context && readsAppContent(method)) context.readApps = true;
    // The MCP cancellation signal (macos_batch) must reach the native request on every path.
    if (ungated.has(method)) return super.request(method, clean, signal);
    const client = this.server?.server.getClientVersion();
    const timeout = Number(process.env.MACOS_COMPUTER_USE_CONSENT_TIMEOUT_MS);
    const tagged: Record<string, unknown> = {
      ...clean,
      consentDefer: true,
      ...(client
        ? { consentClient: { name: client.name, version: client.version } }
        : {}),
      ...(context ? { consentCall: context.callId } : {}),
      ...(timeout >= 1000 ? { consentTimeoutMs: timeout } : {}),
    };
    try {
      return await super.request(method, tagged, signal);
    } catch (error) {
      if (!(error instanceof NativeError) || error.code !== "consent_pending")
        throw error;
      await this.settle(error.details as unknown as Pending, context);
      const { requestId, nonce } = error.details as unknown as Pending;
      return super.request(
        method,
        { ...tagged, consentRequestId: requestId, consentNonce: nonce },
        signal,
      );
    }
  }

  /** Waits for the user's answer: the native prompt, or elicitation when the client offers it. */
  private async settle(pending: Pending, context?: CallContext) {
    const resume =
      context?.tool === "js" ? this.runtime?.suspendTimeout() : undefined;
    const abort = new AbortController();
    const ctx = context?.ctx;
    const progressToken = ctx?.mcpReq._meta?.progressToken;
    let step = 0;
    const progress =
      progressToken === undefined
        ? undefined
        : setInterval(() => {
            void ctx?.mcpReq
              .notify({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: ++step,
                  message: `Waiting for the user to answer the consent prompt for ${pending.app.name}`,
                },
              })
              .catch(() => {});
          }, 3000);
    try {
      if (
        pending.elicitation &&
        this.server?.server.getClientCapabilities()?.elicitation
      )
        void this.elicit(pending, ctx, abort.signal);
      const deadline = Date.now() + pending.expiresInMs + 5000;
      while (Date.now() < deadline) {
        const state = await super.request("consent_wait", {
          requestId: pending.requestId,
          nonce: pending.nonce,
          waitMs: 1000,
        });
        if (state.state !== "pending") break;
      }
    } finally {
      abort.abort();
      if (progress) clearInterval(progress);
      resume?.();
    }
  }

  private async elicit(
    pending: Pending,
    ctx: ServerContext | undefined,
    signal: AbortSignal,
  ) {
    const restricted =
      pending.tier === "full"
        ? ""
        : ` ${pending.app.name} is ${pending.tier === "click" ? "click-only (reading, left clicks, scrolling)" : "read-only"}.`;
    const params = {
      mode: "form" as const,
      message: `macOS Computer Use: ${pending.client} wants to use ${pending.app.name}${pending.app.bundleId ? ` (${pending.app.bundleId})` : ""} to ${pending.operation}.${restricted}${pending.sentinel ? ` Warning: ${pending.sentinel}` : ""} The prompt on the Mac shows the same request and also offers Always Allow.`,
      requestedSchema: {
        type: "object" as const,
        properties: {
          decision: {
            type: "string" as const,
            title: `Allow ${pending.app.name}?`,
            oneOf: [
              { const: "allow_once", title: "Allow once" },
              { const: "allow_session", title: "Allow for this session" },
              { const: "deny", title: "Deny" },
            ],
          },
        },
        required: ["decision"],
      },
    };
    const record = (action: string, decision?: string) =>
      this.elicitations.push({
        requestId: pending.requestId,
        action,
        decision,
        at: new Date().toISOString(),
      });
    try {
      const options = { signal, timeout: pending.expiresInMs + 5000 };
      const result = ctx
        ? await ctx.mcpReq.elicitInput(params, options)
        : await this.server?.server.elicitInput(params, options);
      if (!result || signal.aborted) return;
      const chosen =
        result.action === "decline"
          ? "deny"
          : result.action === "accept"
            ? (result.content?.decision as string | undefined)
            : undefined;
      record(result.action, chosen);
      if (!chosen || !decisions.includes(chosen as (typeof decisions)[number]))
        return;
      await super.request("consent_answer", {
        requestId: pending.requestId,
        nonce: pending.nonce,
        decision: chosen,
      });
    } catch (error) {
      // Unsupported (for example a 2026-07-28 request), cancelled or failed: the native prompt decides.
      if (!signal.aborted)
        record(
          "unavailable",
          error instanceof Error ? error.message.slice(0, 200) : undefined,
        );
    }
  }
}

/**
 * Wraps every tool registered after this call: each call gets a context (consent call id,
 * progress and elicitation), and its result passes through the central data labelling.
 */
export function installConsent(
  server: McpServer,
  worker: ConsentAwareWorker,
  runtime: Runtime,
) {
  worker.server = server;
  worker.runtime = runtime;
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  (server as unknown as { registerTool: unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) =>
    register(name, config, async (...args: unknown[]) => {
      const context: CallContext = {
        callId: randomUUID(),
        tool: name,
        ctx: args[args.length - 1] as ServerContext,
        readApps: false,
      };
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
      title: "Read app consent",
      description:
        "Read-only. App rules are off by default (settings.enforced false): the MCP client's own approval is the only permission layer, and every app is allowed. When the user turns rules on in Apps in the menu-bar item, this lists always-allowed and denied apps, tiers, this session's grants and open prompts. Pass classify (bundle IDs) to see each app's category, tier and decision.",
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
