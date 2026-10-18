// One episode: task setup in the environment, the model ↔ MCP tool loop with step, tool-call,
// wall-clock and cost limits, upstream-style binary grading, and per-episode artifacts.
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";

import { resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  costOf,
  type MessageParam,
  type ModelClient,
  type ModelRequest,
  type ToolDefinition,
  type Usage,
  worstCaseCost,
} from "./models.js";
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
async function withProbe<T>(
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
async function systemDialogs(probe: Client): Promise<string[]> {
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
  "Every step the task names is part of the task, intermediate ones included: \"use the Calculator to work out the average\" means doing the arithmetic in Calculator, because the check reads Calculator too. Doing it another way fails even when the final value is right.",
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
function toToolResultContent(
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
function withoutImages(value: unknown, images: string[]): unknown {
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

export async function runEpisode(options: {
  task: EpisodeTask;
  guest: Guest;
  model: ModelClient;
  limits: Limits;
  budget: Budget;
  directory: string;
  allowTool?: (name: string) => boolean;
}): Promise<EpisodeResult> {
  const { task, guest, model, limits, budget, directory } = options;
  await mkdir(resolve(directory, "images"), { recursive: true });
  const started = Date.now();
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let costUsd = 0;
  let estimated = false;
  let steps = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let status: EpisodeStatus = "done";
  let error: string | undefined;
  /** The model's last text when it stopped calling tools ("DONE ..." or "FAIL ..."). */
  let finalText = "";
  const transcript: string[] = [];
  const toolLog: string[] = [];
  const setupLog: Record<string, unknown> = {};
  /** PNGs saved from the latest tool results (the message the next request ends with). */
  let savedImages: string[] = [];
  let client: Client | undefined;
  // The guest server's stderr (worker crashes, SSH drops), kept with the episode's artifacts.
  const serverStderr: string[] = [];
  const sleep = (seconds?: number) =>
    seconds && limits.delayScale > 0
      ? Bun.sleep(seconds * 1000 * limits.delayScale)
      : Promise.resolve();
  try {
    if (task.setup) await task.setup();
    if (task.environment) {
      const started = await guest.exec(task.environment, 60000);
      setupLog.environment = {
        code: started.code,
        appsAtStart: started.stdout.split("\n").filter(Boolean),
        stderr: started.stderr.slice(-2000),
      };
    }
    if (task.preCommand) {
      const pre = await guest.exec(task.preCommand, 300000);
      setupLog.preCommand = {
        command: task.preCommand,
        code: pre.code,
        stdout: pre.stdout.slice(-4000),
        stderr: pre.stderr.slice(-4000),
        ms: pre.ms,
      };
    }
    // Upstream copies these after pre_command (which often deletes the previous copy). Streamed as
    // base64 on the SSH command's stdin: a command line is capped by SSH's 256 KB packet size.
    if (task.uploads?.length) {
      const uploads: Record<string, unknown>[] = [];
      for (const upload of task.uploads) {
        const target = upload.path.replace(/^~\//, "$HOME/");
        const quoted = `"${target.replaceAll('"', '\\"')}"`;
        const sent = await guest.exec(
          `mkdir -p "$(dirname ${quoted})" && base64 -D > ${quoted}`,
          120000,
          readFileSync(upload.local).toString("base64"),
        );
        uploads.push({
          path: upload.path,
          code: sent.code,
          stderr: sent.stderr.slice(-500),
        });
        if (sent.code !== 0)
          throw new Error(`upload of ${upload.path} failed: ${sent.stderr}`);
      }
      setupLog.uploads = uploads;
    }
    if (task.upstreamSetup) {
      const setup = await task.upstreamSetup(guest, directory);
      setupLog.upstream = setup.summary;
      if (!setup.ok) throw new Error(`upstream setup failed: ${setup.error}`);
    }
    await sleep(task.delays.beforeAction);
    client = new Client({
      name: "macos-computer-use-eval-runner",
      version: "0.1.0",
    });
    const transport = new StdioClientTransport({
      ...guest.mcp,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      serverStderr.push(chunk.toString());
    });
    await client.connect(transport);
    const listed: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      listed.push(...(page.tools as unknown as Record<string, unknown>[]));
      cursor = page.nextCursor;
    } while (cursor);
    const tools = toToolDefinitions(listed, options.allowTool);
    // A separate full-profile connection: the model's default profile hides macos_permissions.
    const { permissions, dialogs } = await withProbe(guest, async (probe) => ({
      permissions: (
        (await probe.callTool({ name: "macos_permissions", arguments: {} }))
          .structuredContent as {
          data?: Record<string, unknown>;
        }
      )?.data,
      dialogs: await systemDialogs(probe),
    }));
    setupLog.systemDialogsAtStart = dialogs;
    if (dialogs.length)
      throw new Error(
        `a system dialog was on screen before the task: ${dialogs.join("; ")}`,
      );
    setupLog.permissions = {
      accessibility: permissions?.accessibility,
      screenRecording: permissions?.screenRecording,
    };
    if (
      permissions?.accessibility !== true ||
      permissions?.screenRecording !== true
    )
      throw new Error(
        "worker lacks Accessibility or Screen Recording in this environment",
      );
    const messages: MessageParam[] = [
      { role: "user", content: [{ type: "text", text: task.instruction }] },
    ];
    const request = (): ModelRequest => ({
      system: systemPrompt,
      messages,
      tools,
      maxTokens: limits.maxTokens,
    });
    for (;;) {
      if (steps >= limits.maxSteps) {
        status = "step_limit";
        break;
      }
      if (Date.now() - started > limits.wallMs) {
        status = "timeout";
        break;
      }
      const worst = worstCaseCost(model.model, request());
      if (budget.spentUsd + worst > budget.capUsd) {
        status = "run_cost_cap";
        break;
      }
      if (costUsd + worst > limits.maxEpisodeUsd) {
        status = "cost_cap";
        break;
      }
      steps++;
      const body = model.body(request());
      const reply = await model.complete(request());
      estimated ||= reply.estimated;
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const)
        usage[key] += reply.usage[key];
      const callCost = costOf(model.model, reply.usage);
      costUsd += callCost;
      budget.spentUsd += callCost;
      transcript.push(
        JSON.stringify({
          step: steps,
          request: {
            model: body.model,
            max_tokens: body.max_tokens,
            messages: messages.length,
            lastMessage: withoutImages(messages.at(-1), [...savedImages]),
          },
          reply: {
            stopReason: reply.stopReason,
            content: reply.content,
            usage: reply.usage,
            costUsd: callCost,
            model: reply.model,
          },
        }),
      );
      if (steps === 1)
        await writeFile(
          resolve(directory, "request-1.json"),
          JSON.stringify(withoutImages(body, []), null, 2),
        );
      messages.push({ role: "assistant", content: reply.content });
      if (reply.stopReason === "refusal") {
        status = "refused";
        break;
      }
      const uses = reply.content.filter(
        (block): block is Anthropic.Beta.BetaToolUseBlock =>
          block.type === "tool_use",
      );
      if (!uses.length) {
        status = "done";
        finalText = reply.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("")
          .trim();
        break;
      }
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      savedImages = [];
      for (const use of uses) {
        if (toolCalls >= limits.maxToolCalls) {
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            is_error: true,
            content: [
              { type: "text", text: "Tool-call limit reached; finish now." },
            ],
          });
          continue;
        }
        toolCalls++;
        const callStarted = performance.now();
        let content: {
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }[];
        let isError = false;
        try {
          const result = await client.callTool(
            {
              name: String(use.name),
              arguments: (use.input ?? {}) as Record<string, unknown>,
            },
            { timeout: 120000 },
          );
          content = result.content as typeof content;
          isError = Boolean(result.isError);
        } catch (callError) {
          // Never replayed: the model decides after observing again. An unknown tool did nothing.
          content = [
            {
              type: "text",
              text: /Tool \S+ not found/.test(String(callError))
                ? `${String(callError)}. Nothing was done; use one of the listed tools.`
                : `Tool call failed or timed out; its effect is unknown. Observe before deciding: ${String(callError)}`,
            },
          ];
          isError = true;
        }
        if (isError) toolErrors++;
        const blocks = toToolResultContent(content);
        for (const [index, block] of blocks.entries()) {
          if (block.type !== "image") continue;
          const file = `images/step-${steps}-${toolCalls}-${index}.png`;
          if (block.source.type === "base64")
            await Bun.write(
              resolve(directory, file),
              Buffer.from(block.source.data, "base64"),
            );
          savedImages.push(file);
        }
        toolLog.push(
          JSON.stringify({
            step: steps,
            tool: use.name,
            input: use.input,
            ms: Math.round(performance.now() - callStarted),
            isError,
            textBytes: content
              .filter((item) => item.type === "text")
              .reduce(
                (sum, item) => sum + Buffer.byteLength(item.text ?? ""),
                0,
              ),
            images: content.filter((item) => item.type === "image").length,
            // Every text item: a js cell's first item is only the "[untrusted data]" flag.
            error: isError
              ? content
                  .filter((item) => item.type === "text")
                  .map((item) => item.text ?? "")
                  .join("\n")
                  .slice(0, 1000)
              : undefined,
          }),
        );
        // The API accepts only text in an error result; an error that carries a screenshot (a
        // blocker's image) goes as a normal result whose first text says it failed.
        const withImage = blocks.some((block) => block.type !== "text");
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          is_error: isError && !withImage,
          content:
            isError && withImage
              ? [
                  { type: "text", text: "Tool error (the call failed):" },
                  ...blocks,
                ]
              : blocks,
        });
      }
      messages.push({ role: "user", content: results });
      if (toolCalls >= limits.maxToolCalls && uses.length) {
        status = "tool_limit";
        break;
      }
    }
    await client
      .callTool({ name: "turn_ended", arguments: { hook_event_name: "Stop" } })
      .catch(() => undefined);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    status = "infrastructure";
  } finally {
    await client?.close().catch(() => undefined);
  }
  // Any system dialog the episode left on screen (it may have changed what the agent saw).
  const dialogsAtEnd = await withProbe(guest, systemDialogs).catch((caught) => [
    `check failed: ${String(caught).slice(0, 200)}`,
  ]);
  // Graded whenever the environment worked: a capped or limited episode may still have finished.
  let score = 0;
  let passedGrader: string | undefined;
  if (status !== "infrastructure" && task.upstreamGrade) {
    await sleep(task.delays.beforeGrading);
    const agentFailed = status === "done" && /^FAIL\b/i.test(finalText);
    const graded = await task
      .upstreamGrade(guest, directory, agentFailed)
      .catch((caught) => ({
        score: 0,
        error: caught instanceof Error ? caught.message : String(caught),
        details: undefined,
      }));
    score = graded.score;
    if (graded.error) error = `grader: ${graded.error.slice(0, 500)}`;
    await writeFile(
      resolve(directory, "grade.json"),
      JSON.stringify(
        {
          score,
          grader: "upstream_python",
          agentFailed,
          error: graded.error,
          details: graded.details,
        },
        null,
        2,
      ),
    );
  } else if (status !== "infrastructure") {
    await sleep(task.delays.beforeGrading);
    const graded = await grade(guest, task.graders);
    score = graded.score;
    passedGrader = graded.passed;
    await writeFile(
      resolve(directory, "grade.json"),
      JSON.stringify(
        {
          score,
          passed: passedGrader,
          runs: graded.runs.map((run) => ({
            command: run.command,
            code: run.exec.code,
            stdout: run.exec.stdout.slice(-4000),
            stderr: run.exec.stderr.slice(-4000),
            ms: run.exec.ms,
          })),
        },
        null,
        2,
      ),
    );
  }
  const result: EpisodeResult = {
    task: task.id,
    status,
    score,
    passedGrader,
    steps,
    toolCalls,
    toolErrors,
    usage,
    usageEstimated: estimated,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    wallMs: Date.now() - started,
    model: model.model,
    error,
    ...(dialogsAtEnd.length ? { systemDialogs: dialogsAtEnd } : {}),
    finishedAt: new Date().toISOString(),
  };
  await writeFile(
    resolve(directory, "transcript.jsonl"),
    `${transcript.join("\n")}\n`,
  );
  await writeFile(
    resolve(directory, "tool-calls.jsonl"),
    `${toolLog.join("\n")}\n`,
  );
  await writeFile(
    resolve(directory, "server-stderr.log"),
    serverStderr.join("").slice(-200000),
  );
  await writeFile(
    resolve(directory, "setup.json"),
    JSON.stringify(setupLog, null, 2),
  );
  await writeFile(
    resolve(directory, "summary.json"),
    JSON.stringify(result, null, 2),
  );
  return result;
}
