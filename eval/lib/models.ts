// Model clients for the live runner. The agent loop speaks the Messages API's content-block shapes;
// AnthropicModel sends them through the official SDK (loaded at run time from eval/node_modules),
// MockModel scripts tool calls for the local fixture episode and never touches the network.

export type Block = { type: string } & Record<string, unknown>;
export type Message = { role: "user" | "assistant"; content: Block[] };
export type ToolDefinition = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};
export type ModelRequest = {
  system: string;
  messages: Message[];
  tools: ToolDefinition[];
  maxTokens: number;
};
export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};
export type ModelReply = {
  content: Block[];
  stopReason: string;
  usage: Usage;
  model: string;
  /** True when the usage is an estimate (mock), not an API report. */
  estimated: boolean;
};
export interface ModelClient {
  readonly name: string;
  readonly model: string;
  /** The exact request body this client sends for `request` (written to artifacts). */
  body(request: ModelRequest): Record<string, unknown>;
  complete(request: ModelRequest): Promise<ModelReply>;
}

// ---------------------------------------------------------------- pricing and caps
/** USD per million tokens (claude-api skill, cached 2026-10-06); cache writes at the 5-minute TTL. */
export const prices: Record<
  string,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
> = {
  "claude-sonnet-5-5": {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
  },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};
export function priceOf(model: string) {
  const price = prices[model];
  if (!price)
    throw new Error(`no price for ${model}; add it to eval/lib/models.ts`);
  return price;
}
export function costOf(model: string, usage: Usage): number {
  const price = priceOf(model);
  return (
    (usage.input * price.input +
      usage.output * price.output +
      usage.cacheRead * price.cacheRead +
      usage.cacheWrite * price.cacheWrite) /
    1e6
  );
}
/** Rough token count of any value: 4 characters per token, images at the high-resolution cap. */
export function estimateTokens(value: unknown): number {
  let images = 0;
  const text = JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && (item as Block).type === "image") {
      images++;
      return "[image]";
    }
    return item;
  });
  return Math.ceil((text?.length ?? 0) / 4) + images * 4784;
}
/** Rough input size of a request. */
export function estimateInputTokens(request: ModelRequest): number {
  return estimateTokens({
    system: request.system,
    tools: request.tools,
    messages: request.messages,
  });
}
/** Worst case for one call: all input uncached plus a full `max_tokens` of output. */
export function worstCaseCost(model: string, request: ModelRequest): number {
  const price = priceOf(model);
  return (
    (estimateInputTokens(request) * price.input +
      request.maxTokens * price.output) /
    1e6
  );
}

// ---------------------------------------------------------------- Anthropic
/** The one SDK method the runner calls, as the SDK exposes it. */
type SdkClient = {
  beta: {
    messages: {
      create(body: Record<string, unknown>): Promise<{
        content: Block[];
        stop_reason: string | null;
        model: string;
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_read_input_tokens?: number | null;
          cache_creation_input_tokens?: number | null;
        };
      }>;
    };
  };
};

export type AnthropicOptions = {
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
};

/**
 * Claude through the official SDK with automatic prompt caching (top-level cache_control), the
 * chosen effort and server-side refusal fallback ("default" form). The SDK is installed into
 * eval/node_modules by `bun install --cwd eval`; it is imported only when a real run starts.
 */
export class AnthropicModel implements ModelClient {
  readonly name = "anthropic";
  private client: SdkClient | undefined;
  constructor(private readonly options: AnthropicOptions) {}
  get model() {
    return this.options.model;
  }
  body(request: ModelRequest): Record<string, unknown> {
    return {
      model: this.options.model,
      max_tokens: request.maxTokens,
      system: request.system,
      tools: request.tools,
      messages: request.messages,
      // Caches the longest cacheable prefix on every turn (tools, system, earlier turns).
      cache_control: { type: "ephemeral" },
      output_config: { effort: this.options.effort },
      // Server-side refusal fallback; Sonnet 5.5 accepts only the "default" form, Claude API only.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    };
  }
  private async sdk(): Promise<SdkClient> {
    if (this.client) return this.client;
    const specifier = "@anthropic-ai/sdk";
    let module: { default: new () => SdkClient };
    try {
      module = await import(specifier);
    } catch {
      throw new Error(
        "The Anthropic SDK is not installed: run `bun install --cwd eval` (needs approval).",
      );
    }
    // Credentials resolve as the SDK documents: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or a profile.
    this.client = new module.default();
    return this.client;
  }
  async complete(request: ModelRequest): Promise<ModelReply> {
    const client = await this.sdk();
    const response = await client.beta.messages.create(this.body(request));
    return {
      content: response.content,
      stopReason: response.stop_reason ?? "unknown",
      model: response.model,
      estimated: false,
      usage: {
        input: response.usage.input_tokens,
        output: response.usage.output_tokens,
        cacheRead: response.usage.cache_read_input_tokens ?? 0,
        cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }
}

// ---------------------------------------------------------------- mock
type Observation = {
  observationId?: string;
  elements?: { elementId: string; role: string; title?: string }[];
};
/** Finds the latest observation in the conversation's tool results. */
function latestObservation(messages: Message[]): Observation | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const block of messages[i].content) {
      if (block.type !== "tool_result") continue;
      const parts = (block.content ?? []) as Block[];
      for (const part of parts) {
        if (part.type !== "text") continue;
        try {
          const parsed = JSON.parse(String(part.text)) as {
            data?: Observation;
          };
          if (parsed.data?.observationId && parsed.data.elements)
            return parsed.data;
        } catch {}
      }
    }
  }
  return undefined;
}
let mockId = 0;
const toolUse = (name: string, input: Record<string, unknown>): Block => ({
  type: "tool_use",
  id: `toolu_mock_${++mockId}`,
  name,
  input,
});

export type MockPolicy = "click-increment" | "never-done";

/**
 * Scripted agent for the local fixture: `click-increment` observes the fixture and clicks its
 * Increment button `clicks` times, observing before each click; `never-done` keeps observing
 * (exercises the step limit). Usage is estimated from request size so the caps are exercised.
 */
export class MockModel implements ModelClient {
  readonly name = "mock";
  readonly model = "claude-sonnet-5-5";
  private clicked = 0;
  private screenshotTaken = false;
  private target: string;
  constructor(
    private readonly policy: MockPolicy,
    private readonly app: string,
    private readonly clicks = 3,
  ) {
    this.target = app;
  }
  body(request: ModelRequest): Record<string, unknown> {
    return new AnthropicModel({ model: this.model, effort: "medium" }).body(
      request,
    );
  }
  async complete(request: ModelRequest): Promise<ModelReply> {
    // A conversation with only the task message is a new episode; target its fixture by pid.
    if (request.messages.length === 1) {
      this.clicked = 0;
      this.screenshotTaken = false;
      const pid = JSON.stringify(request.messages[0].content).match(
        /process ID is (\d+)/,
      )?.[1];
      this.target = pid ?? this.app;
    }
    const last = request.messages.at(-1);
    const lastWasObserve =
      last?.role === "user" &&
      last.content.some((block) => block.type === "tool_result") &&
      latestObservation([last]) !== undefined;
    let content: Block[];
    let stopReason = "tool_use";
    if (this.policy === "click-increment" && !this.screenshotTaken) {
      // Exercises image results: one window capture before the first observation.
      this.screenshotTaken = true;
      content = [toolUse("macos_screenshot", { app: this.target })];
    } else if (this.policy === "never-done") {
      content = [toolUse("macos_observe", { app: this.target, limit: 50 })];
    } else if (this.clicked >= this.clicks && !lastWasObserve) {
      content = [toolUse("macos_observe", { app: this.target, limit: 50 })];
    } else if (this.clicked >= this.clicks) {
      content = [{ type: "text", text: "DONE" }];
      stopReason = "end_turn";
    } else if (!lastWasObserve) {
      content = [toolUse("macos_observe", { app: this.target, limit: 50 })];
    } else {
      const observation = latestObservation(request.messages);
      const button = observation?.elements?.find(
        (item) => item.role === "AXButton" && item.title === "Increment",
      );
      if (!observation?.observationId || !button) {
        content = [{ type: "text", text: "FAIL: Increment button not found" }];
        stopReason = "end_turn";
      } else {
        this.clicked++;
        content = [
          toolUse("macos_click", {
            observationId: observation.observationId,
            elementId: button.elementId,
          }),
        ];
      }
    }
    const input = estimateInputTokens(request);
    const newest = estimateTokens(last ?? {});
    const output = Math.ceil(JSON.stringify(content).length / 4);
    return {
      content,
      stopReason,
      model: this.model,
      estimated: true,
      // As if the previous turns were cached: only the newest message is uncached input.
      usage: {
        input: newest,
        cacheRead: Math.max(0, input - newest),
        cacheWrite: newest,
        output,
      },
    };
  }
}
