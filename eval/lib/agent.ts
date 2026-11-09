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
  type Usage,
  worstCaseCost,
} from "./models.js";
import type { Guest } from "./vm.js";

export type {
  Budget,
  EpisodeResult,
  EpisodeStatus,
  EpisodeTask,
  Limits,
} from "./agent-support.js";
export { grade, systemPrompt, toToolDefinitions } from "./agent-support.js";

import {
  type Budget,
  type EpisodeResult,
  type EpisodeStatus,
  type EpisodeTask,
  grade,
  type Limits,
  systemDialogs,
  systemPrompt,
  toToolDefinitions,
  toToolResultContent,
  withoutImages,
  withProbe,
} from "./agent-support.js";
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
    if (guest.verifyBenchmarkConfiguration) {
      setupLog.benchmarkConfiguration =
        await guest.verifyBenchmarkConfiguration();
    }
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
    if (guest.verifyBenchmarkConfiguration) {
      const names = listed.map((tool) => tool.name);
      setupLog.modelToolNames = names;
      if (
        !names.includes("js") ||
        !names.includes("macos_observe") ||
        names.includes("macos_permissions")
      ) {
        throw new Error(
          "Selected runtime did not publish the benchmark core profile",
        );
      }
    }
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
    if (guest.verifyBenchmarkConfiguration) {
      const policy = permissions.foregroundPolicy;
      const mode =
        policy && typeof policy === "object" && "mode" in policy
          ? policy.mode
          : undefined;
      setupLog.effectivePolicy = {
        foregroundMode: mode,
        automationPrompt: permissions.automationPrompt,
      };
      if (mode !== "always" || permissions.automationPrompt !== "allow") {
        throw new Error(
          "Benchmark runtime policy differs from the verified guest setup",
        );
      }
      await writeFile(
        resolve(directory, "setup.json"),
        JSON.stringify(setupLog, null, 2),
      );
    }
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
      const worst = model.reservation
        ? await model.reservation(request())
        : worstCaseCost(model.model, request(), model.name === "anthropic");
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
      const callCost = costOf(model.model, reply.usage, reply.inferenceGeo);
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
            inferenceGeo: reply.inferenceGeo,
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
