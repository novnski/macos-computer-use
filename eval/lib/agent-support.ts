// One episode: task setup in the environment, the model ↔ MCP tool loop with step, tool-call,
// wall-clock and cost limits, upstream-style binary grading, and per-episode artifacts.
import { readFileSync } from "node:fs";

import { resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { ToolDefinition, Usage } from "./models.js";
import { type Exec, type Guest, withFullProfile } from "./vm.js";

export type EpisodeTask = {
  id: string;
  instruction: string;
  preCommand?: string;
  /** Host files copied into the guest after preCommand (upstream pre_upload_files). */
  uploads?: { local: string; path: string }[];
  /** Guest command run before preCommand: the upstream harness's own background helpers. */
  environment?: string;
  /** Upstream graders; binary grading uses the score-100 ones in order. */
  graders: { command: string; score: number }[];
  delays: { beforeAction?: number; beforeGrading?: number };
  /** Built-in fixture setup for the local mock episode (never an upstream task). */
  setup?: () => Promise<void>;
  /** Upstream setup run after uploads (the OSWorld port's config steps, eval/lib/osworld.ts). */
  upstreamSetup?: (
    guest: Guest,
    directory: string,
  ) => Promise<{ ok: boolean; error?: string; summary: unknown }>;
  /** Upstream grader used instead of `graders` (the OSWorld port's Python evaluator). Upstream
   * scores "infeasible" tasks by whether the agent's last action was FAIL. */
  upstreamGrade?: (
    guest: Guest,
    directory: string,
    agentFailed: boolean,
  ) => Promise<{ score: number; error?: string; details: unknown }>;
};
export type Limits = {
  maxSteps: number;
  maxToolCalls: number;
  wallMs: number;
  maxEpisodeUsd: number;
  maxTokens: number;
  /** Upstream delays are scaled (0 skips them) for fixture runs. */
  delayScale: number;
};
export type Budget = { spentUsd: number; capUsd: number };
export type EpisodeStatus =
  | "done"
  | "step_limit"
  | "tool_limit"
  | "timeout"
  | "cost_cap"
  | "run_cost_cap"
  | "refused"
  | "infrastructure";
export type EpisodeResult = {
  task: string;
  status: EpisodeStatus;
  score: number;
  passedGrader?: string;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  usage: Usage;
  usageEstimated: boolean;
  costUsd: number;
  wallMs: number;
  model: string;
  error?: string;
  /** System dialogs (security, permission, Gatekeeper, system alerts) on screen when the episode ended. */
  systemDialogs?: string[];
  finishedAt: string;
};

/** A full-profile connection for the runner's own checks; the model keeps the default profile. */
export async function withProbe<T>(
  guest: Guest,
  fn: (probe: Client) => Promise<T>,
): Promise<T> {
  const probe = new Client({
    name: "macos-computer-use-eval-probe",
    version: "0.1.0",
  });
  await probe.connect(
    new StdioClientTransport({ ...withFullProfile(guest.mcp), stderr: "pipe" }),
  );
  try {
    return await fn(probe);
  } finally {
    await probe.close().catch(() => undefined);
  }
}

/**
 * System dialogs on the guest's screen (macos_blockers without an app). A capture or permission
 * prompt that nobody answers changes what the agent can see and click, so an episode that starts
 * with one is an infrastructure failure and one that ends with one is flagged in its summary.
 */
export async function systemDialogs(probe: Client): Promise<string[]> {
  const reply = await probe.callTool({ name: "macos_blockers", arguments: {} });
  const blockers =
    (
      reply.structuredContent as
        | { data?: { blockers?: Record<string, unknown>[] } }
        | undefined
    )?.data?.blockers ?? [];
  return blockers
    .filter((item) => item.scope === "system" || item.protected === true)
    .map(
      (item) =>
        `${String(item.ownerName ?? item.ownerBundleId ?? "?")} (${String(item.kind ?? "?")})${item.title ? `: ${String(item.title)}` : ""}`,
    );
}

/**
 * Static operating prompt (no task text), so tools + system are one cacheable prefix across every
 * episode; the task is the first user message.
 */
/**
 * The product's own agent guide (skills/macos-computer-use/SKILL.md), as a Claude Code user with
 * the skill installed would have it. Only the harness facts are added around it.
 */
const skillGuide = readFileSync(
  resolve(import.meta.dir, "../../skills/macos-computer-use/SKILL.md"),
  "utf8",
).replace(/^---[\s\S]*?---\n/, "");
export const systemPrompt = [
  "You operate a macOS virtual machine through the macos-computer-use tools. The user's first message is the task.",
  "Only the machine's final state is graded; nobody reads your messages. Put every result where the task asks for it (into the app, document or file), and do nothing the task did not ask for.",
  "This machine is disposable: bringing apps to the front is allowed. Some tasks are checked against the frontmost app, so leave the relevant app in front when you finish.",
  "If the task names no app, it means the app that is in front when you start (the task's setup put it there). If it names an app or a way to do something (\"use the Calculator\"), use exactly that, even when you know a shortcut: the check may read that app's state.",
  'Every step the task names is part of the task, intermediate ones included: "use the Calculator to work out the average" means doing the arithmetic in Calculator, because the check reads Calculator too. Doing it another way fails even when the final value is right.',
  "Copy text from its source (the document, file or page) instead of retyping it from memory. Before you reply DONE, read the result back where the task asked for it (open the note, file, cell or setting and look); a script's success is not proof.",
  'When the task is complete, reply with a short final message starting with "DONE". If it cannot be done, reply starting with "FAIL" and say why. Do not ask questions; nobody will answer.',
  "The tools' own usage guide follows.",
  skillGuide,
].join("\n\n");

/** MCP tools → API tool definitions; refuses names or schemas the API would reject. */
export function toToolDefinitions(
  tools: Record<string, unknown>[],
  allow: (name: string) => boolean = () => true,
): ToolDefinition[] {
  return tools
    .filter((tool) => allow(String(tool.name)))
    .map((tool) => {
      const name = String(tool.name);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name))
        throw new Error(`tool name ${name} is not valid for the API`);
      const { $schema: _schema, ...schema } = (tool.inputSchema ??
        {}) as Record<string, unknown>;
      if (schema.type !== "object")
        throw new Error(`tool ${name} input schema is not an object`);
      return {
        name,
        description: String(tool.description ?? tool.title ?? name).slice(
          0,
          4000,
        ),
        input_schema: schema as ToolDefinition["input_schema"],
      };
    });
}

type ResultPart =
  | Anthropic.Beta.BetaTextBlockParam
  | Anthropic.Beta.BetaImageBlockParam;
const imageTypes = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;
/** CallToolResult content → tool_result content blocks (text and images, as Claude Code does). */
export function toToolResultContent(
  content: { type: string; text?: string; data?: string; mimeType?: string }[],
): ResultPart[] {
  const blocks: ResultPart[] = [];
  for (const item of content) {
    if (item.type === "text")
      blocks.push({ type: "text", text: item.text ?? "" });
    else if (item.type === "image" && item.data) {
      const mediaType =
        imageTypes.find((type) => type === item.mimeType) ?? "image/png";
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: mediaType, data: item.data },
      });
    }
  }
  return blocks.length ? blocks : [{ type: "text", text: "(no content)" }];
}

/** Upstream binary grading: score-100 graders in order; the first printing "true" passes. */
export async function grade(guest: Guest, graders: EpisodeTask["graders"]) {
  const runs: { command: string; exec: Exec }[] = [];
  for (const grader of graders.filter((item) => item.score === 100)) {
    const exec = await guest.exec(grader.command, 120000);
    runs.push({ command: grader.command, exec });
    if (exec.code === 0 && exec.stdout.toLowerCase().includes("true"))
      return { score: 1, passed: grader.command, runs };
  }
  return { score: 0, passed: undefined, runs };
}

/** Removes base64 image data from a value written to the transcript (the PNGs are saved apart). */
export function withoutImages(value: unknown, images: string[]): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, item) => {
      if (
        item &&
        typeof item === "object" &&
        item.type === "image" &&
        item.source?.data
      )
        return { type: "image", file: images.shift() ?? "(saved)" };
      return item;
    }),
  );
}
