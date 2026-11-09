// Paid calls use the pinned SDK. Local fixture replies never call the provider.
import type Anthropic from "@anthropic-ai/sdk";

export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlock = Anthropic.Beta.BetaContentBlock;
export type ToolDefinition = Anthropic.Beta.BetaTool;
export type CreateParams =
  Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
export type ModelRequest = {
  /** Static operating prompt; cached across episodes with its own breakpoint. */
  system: string;
  messages: MessageParam[];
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
  content: ContentBlock[];
  stopReason: string;
  usage: Usage;
  model: string;
  /** Verified response usage geography. Local fixture replies omit it. */
  inferenceGeo?: InferenceGeo;
  /** True when the usage is an estimate (mock), not an API report. */
  estimated: boolean;
};
export interface ModelClient {
  readonly name: string;
  readonly model: string;
  /** The exact request body this client sends for `request` (written to artifacts, no key). */
  body(request: ModelRequest): CreateParams;
  reservation?(request: ModelRequest): Promise<number>;
  complete(request: ModelRequest): Promise<ModelReply>;
}
/** A model call that failed for reasons outside the model's behaviour (network, rate limit, API). */
export class ModelInfrastructureError extends Error {}

// ---------------------------------------------------------------- pricing and caps
/** Standard USD per million tokens, public documentation verified 2026-11-09. */
export const prices: Record<
  string,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
> = {
  "claude-sonnet-5-5": {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
  },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};
const inferenceGeoMultipliers = { global: 1, us: 1.1 } as const;
type InferenceGeo = keyof typeof inferenceGeoMultipliers;
const reservationMultiplier = Math.max(
  ...Object.values(inferenceGeoMultipliers),
);
export const pricingProvenance = {
  verifiedAt: "2026-11-09",
  sources: [
    "https://platform.claude.com/docs/en/models/sonnet-5-5/overview",
    "https://platform.claude.com/docs/en/about-claude/pricing",
    "https://platform.claude.com/docs/en/manage-claude/data-residency",
    "https://platform.claude.com/docs/en/api/typescript/beta/messages/create",
  ],
  units: "USD per million tokens",
  cacheWriteTtl: "5m",
  prices,
  inferenceGeo: {
    request: "workspace_default",
    observedFrom: "usage.inference_geo",
    multipliers: inferenceGeoMultipliers,
    reservationMultiplier,
    missingOrUnsupported: "unresolved",
  },
  sdkRetries: 0,
  serverFallbacks: false,
  reservation:
    "Official no-cost countTokens plus 1024 protocol tokens at highest input/cache-write rate, plus full max_tokens output, at the highest supported inference multiplier; unknown counters block paid dispatch",
} as const;
export function priceOf(model: string) {
  const price = prices[model];
  if (!price)
    throw new Error(`no price for ${model}; add it to eval/lib/models.ts`);
  return price;
}
export function costOf(
  model: string,
  usage: Usage,
  inferenceGeo?: InferenceGeo,
): number {
  const price = priceOf(model);
  const standardCost =
    (usage.input * price.input +
      usage.output * price.output +
      usage.cacheRead * price.cacheRead +
      usage.cacheWrite * price.cacheWrite) /
    1e6;
  return (
    standardCost *
    (inferenceGeo === undefined ? 1 : inferenceGeoMultipliers[inferenceGeo])
  );
}
// Offline estimate for planning and unpaid fixtures. Paid requests require countTokens.
export function estimateTokens(value: unknown): number {
  let images = 0;
  const text = JSON.stringify(value, (_key, item) => {
    if (
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "image"
    ) {
      images++;
      return "[image]";
    }
    return item;
  });
  return Math.ceil((text?.length ?? 0) / 4) + images * 4784;
}
export function estimateInputTokens(request: ModelRequest): number {
  return estimateTokens({
    system: request.system,
    tools: request.tools,
    messages: request.messages,
  });
}
/** Worst case for one call: all input uncached plus a full `max_tokens` of output. */
export function worstCaseCost(
  model: string,
  request: ModelRequest,
  conservative = false,
): number {
  const price = priceOf(model);
  let input = estimateInputTokens(request);
  if (conservative) {
    let imageBound = 0;
    const serialized = JSON.stringify(request, (_key, item) => {
      if (item && typeof item === "object" && item.type === "image") {
        imageBound += Math.max(4784, Buffer.byteLength(JSON.stringify(item)));
        return "[image]";
      }
      return item;
    });
    // Byte bound instead of the planning-only four-characters/token estimate, with protocol
    // allowance per message/tool. Reserve the highest configured input/cache-write rate.
    input =
      Buffer.byteLength(serialized) +
      imageBound +
      1024 * (request.messages.length + request.tools.length + 1);
  }
  return (
    (input *
      (conservative
        ? Math.max(price.input, price.cacheRead, price.cacheWrite)
        : price.input) +
      request.maxTokens * price.output) /
    1e6
  );
}

function requestBody(
  model: string,
  effort: AnthropicOptions["effort"],
  request: ModelRequest,
): CreateParams {
  return {
    model,
    max_tokens: request.maxTokens,
    // The tools and this static prompt form a prefix shared by every episode: an explicit
    // breakpoint here, plus automatic caching (top-level cache_control) for each episode's history.
    system: [
      {
        type: "text",
        text: request.system,
        cache_control: { type: "ephemeral", ttl: "5m" },
      },
    ],
    tools: request.tools,
    messages: request.messages,
    cache_control: { type: "ephemeral", ttl: "5m" },
    output_config: { effort },
    // Server-side fallbacks are opt-in. Do not send the fallback beta or configuration.
  };
}

// ---------------------------------------------------------------- Anthropic
export type AnthropicOptions = {
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
};

/** Claude through the official SDK. The runner supplies its isolated in-memory credential. */
export class AnthropicModel implements ModelClient {
  readonly name = "anthropic";
  private client: Anthropic | undefined;
  private sdk: typeof Anthropic | undefined;
  private reservedRequest: string | undefined;
  private reservedInputTokens = 0;
  readonly #apiKey: string | undefined;
  constructor(
    private readonly options: AnthropicOptions,
    apiKey?: string,
  ) {
    this.#apiKey = apiKey;
  }
  get model() {
    return this.options.model;
  }
  #errorMessage(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const key = this.#apiKey ?? process.env.ANTHROPIC_API_KEY;
    return key ? message.replaceAll(key, "[redacted]") : message;
  }
  body(request: ModelRequest): CreateParams {
    return requestBody(this.options.model, this.options.effort, request);
  }
  private async connect(): Promise<Anthropic> {
    if (this.client) return this.client;
    const apiKey = this.#apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey)
      throw new ModelInfrastructureError("ANTHROPIC_API_KEY is not set");
    let module: { default: typeof Anthropic };
    try {
      module = await import("@anthropic-ai/sdk");
    } catch {
      throw new ModelInfrastructureError(
        "The Anthropic SDK is not installed: run `bun install --cwd eval`.",
      );
    }
    this.sdk = module.default;
    // The spend ledger owns retry admission; an unobserved billable response must never be replayed.
    this.client = new module.default({
      apiKey,
      logLevel: "off",
      maxRetries: 0,
      timeout: 600000,
    });
    return this.client;
  }
  async reservation(request: ModelRequest): Promise<number> {
    const client = await this.connect();
    const body = this.body(request);
    const count = await client.beta.messages
      .countTokens({
        model: this.model,
        messages: request.messages,
        system: body.system,
        tools: request.tools,
      })
      .catch((error: unknown) => {
        throw new ModelInfrastructureError(this.#errorMessage(error));
      });
    if (!Number.isSafeInteger(count.input_tokens) || count.input_tokens < 0)
      throw new ModelInfrastructureError(
        "Invalid countTokens result; no paid request was sent",
      );
    this.reservedRequest = JSON.stringify(request);
    this.reservedInputTokens = count.input_tokens + 1024;
    const price = priceOf(this.model);
    const standardReserve =
      ((count.input_tokens + 1024) *
        Math.max(price.input, price.cacheRead, price.cacheWrite) +
        request.maxTokens * price.output) /
      1e6;
    return standardReserve * reservationMultiplier;
  }
  async complete(request: ModelRequest): Promise<ModelReply> {
    if (this.reservedRequest !== JSON.stringify(request))
      throw new ModelInfrastructureError(
        "A matching verified token reservation is required before paid dispatch",
      );
    const client = await this.connect();
    const sdk = this.sdk as typeof Anthropic;
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await client.beta.messages.create(this.body(request));
    } catch (error) {
      const message = this.#errorMessage(error);
      // Typed errors, most specific first. None of these is the model's behaviour, so the episode
      // ends as infrastructure; the durable spend ledger refuses a retry if delivery is unresolved.
      if (error instanceof sdk.AuthenticationError)
        throw new ModelInfrastructureError(`authentication failed: ${message}`);
      if (error instanceof sdk.BadRequestError)
        throw new ModelInfrastructureError(
          `request rejected (400): ${message}`,
        );
      if (error instanceof sdk.RateLimitError)
        throw new ModelInfrastructureError(`rate limited: ${message}`);
      if (error instanceof sdk.APIConnectionError)
        throw new ModelInfrastructureError(`connection failed: ${message}`);
      if (error instanceof sdk.APIError)
        throw new ModelInfrastructureError(
          `API error ${error.status}: ${message}`,
        );
      throw new ModelInfrastructureError(message);
    }
    if (response.model !== this.model)
      throw new ModelInfrastructureError(
        `Unapproved serving model ${this.#errorMessage(response.model)}; spending requires reconciliation`,
      );
    const iterations = response.usage.iterations;
    if (
      iterations?.some((item) => item.type !== "message") ||
      (iterations?.length ?? 0) > 1 ||
      response.content.some((item) => item.type === "fallback")
    )
      throw new ModelInfrastructureError(
        "Unexpected server-side model iterations; spending requires reconciliation",
      );
    if ((response.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0)
      throw new ModelInfrastructureError(
        "Unexpected one-hour cache billing; spending requires reconciliation",
      );
    const inferenceGeo = response.usage.inference_geo;
    if (inferenceGeo !== "global" && inferenceGeo !== "us") {
      throw new ModelInfrastructureError(
        "Response inference geography is missing or unsupported; spending requires reconciliation",
      );
    }
    const reportedCount = (value: unknown): number => {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      )
        throw new ModelInfrastructureError(
          "Invalid API usage; spending requires reconciliation",
        );
      return value;
    };
    const usage: Usage = {
      input: reportedCount(response.usage.input_tokens),
      output: reportedCount(response.usage.output_tokens),
      cacheRead: reportedCount(response.usage.cache_read_input_tokens),
      cacheWrite: reportedCount(response.usage.cache_creation_input_tokens),
    };
    if (
      usage.output > request.maxTokens ||
      usage.input + usage.cacheRead + usage.cacheWrite >
        this.reservedInputTokens
    )
      throw new ModelInfrastructureError(
        "Reported usage exceeded the verified reservation; spending requires reconciliation",
      );
    return {
      content: response.content,
      stopReason: response.stop_reason ?? "unknown",
      model: response.model,
      inferenceGeo,
      estimated: false,
      usage,
    };
  }
}

// ---------------------------------------------------------------- mock
type Observation = {
  observationId?: string;
  elements?: { elementId: string; role: string; title?: string }[];
};
/**
 * Reads an observation from tool-result text: the JSON form (`{"data":{"observationId",…}}`) or the
 * compact text form (`observationId=<id>` and `[12] AXButton "Increment"` lines).
 */
function parseObservation(text: string): Observation | undefined {
  try {
    const parsed = JSON.parse(text) as { data?: Observation };
    if (parsed.data?.observationId && parsed.data.elements) return parsed.data;
  } catch {}
  const id = text.match(/observationId=([0-9A-Fa-f-]{36})/)?.[1];
  if (!id) return undefined;
  const elements = [
    ...text.matchAll(/\[(\d+)\] (AX\w+)(?: "((?:[^"\\]|\\.)*)")?/g),
  ].map((match) => ({
    elementId: match[1],
    role: match[2],
    title: match[3],
  }));
  return { observationId: id, elements };
}
/** Finds the latest observation in the conversation's tool results. */
function latestObservation(messages: MessageParam[]): Observation | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i].content;
    if (typeof content === "string") continue;
    for (const block of content) {
      if (block.type !== "tool_result" || typeof block.content === "string")
        continue;
      for (const part of block.content ?? []) {
        if (part.type !== "text") continue;
        const parsed = parseObservation(part.text);
        if (parsed) return parsed;
      }
    }
  }
  return undefined;
}
let mockId = 0;
const toolUse = (
  name: string,
  input: Record<string, unknown>,
): ContentBlock => ({
  type: "tool_use",
  id: `toolu_mock_${++mockId}`,
  name,
  input,
});
const text = (value: string): ContentBlock => ({
  type: "text",
  text: value,
  citations: null,
});

export type MockPolicy = "click-increment" | "never-done";

/**
 * Scripted agent for the local fixture: `click-increment` captures the window once, then observes
 * and clicks the Increment button `clicks` times, observing before each click; `never-done` keeps
 * observing (exercises the step limit). Usage is estimated from request size, with the newest
 * message as uncached input and the rest as cache reads, so the caps are exercised.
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
  body(request: ModelRequest): CreateParams {
    return requestBody(this.model, "medium", request);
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
      last?.role === "user" && latestObservation([last]) !== undefined;
    let content: ContentBlock[];
    let stopReason = "tool_use";
    if (this.policy === "click-increment" && !this.screenshotTaken) {
      this.screenshotTaken = true;
      content = [toolUse("macos_screenshot", { app: this.target })];
    } else if (this.policy === "never-done" || !lastWasObserve) {
      content = [toolUse("macos_observe", { app: this.target, limit: 50 })];
    } else if (this.clicked >= this.clicks) {
      content = [text("DONE")];
      stopReason = "end_turn";
    } else {
      const observation = latestObservation(request.messages);
      const button = observation?.elements?.find(
        (item) => item.role === "AXButton" && item.title === "Increment",
      );
      if (!observation?.observationId || !button) {
        content = [text("FAIL: Increment button not found")];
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
    return {
      content,
      stopReason,
      model: this.model,
      estimated: true,
      usage: {
        input: newest,
        cacheRead: Math.max(0, input - newest),
        cacheWrite: newest,
        output: Math.ceil(JSON.stringify(content).length / 4),
      },
    };
  }
}

/**
 * No model: ends every episode at once with a fixed final message ("DONE" or "FAIL"), so a run
 * checks task setup and grading alone (the OSWorld port's `--no-agent`). Spends nothing.
 */
export class NoAgentModel implements ModelClient {
  readonly name = "no-agent";
  readonly model = "claude-sonnet-5-5";
  constructor(private readonly reply: "DONE" | "FAIL") {}
  body(request: ModelRequest): CreateParams {
    return requestBody(this.model, "medium", request);
  }
  async complete(): Promise<ModelReply> {
    return {
      content: [text(`${this.reply} (no agent: setup and grading check)`)],
      stopReason: "end_turn",
      model: this.model,
      estimated: true,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  }
}
