import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Budget,
  type EpisodeResult,
  type EpisodeTask,
  type Limits,
  runEpisode,
} from "./agent.js";
import type { ModelClient } from "./models.js";
import type { Guest, Provider } from "./vm.js";

// ---------------------------------------------------------------- progress
type Progress = { done: Map<string, EpisodeResult>; spentUsd: number };
async function readProgress(directory: string): Promise<Progress> {
  const text = await readFile(
    resolve(directory, "progress.jsonl"),
    "utf8",
  ).catch(() => "");
  const done = new Map<string, EpisodeResult>();
  let spentUsd = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const result = JSON.parse(line) as EpisodeResult;
    done.set(result.task, result);
    spentUsd += result.costUsd;
  }
  // Final episode rows omit earlier infrastructure attempts. A completed run's receipt
  // retains their spending so a resumed run cannot spend the same allowance again.
  const previous = resolve(directory, "run-result.json");
  if (existsSync(previous)) {
    const receipt = JSON.parse(await readFile(previous, "utf8"));
    if (
      receipt.version !== 1 ||
      !Number.isFinite(receipt.spentUsd) ||
      receipt.spentUsd < 0
    )
      throw new Error(
        "Previous benchmark spend receipt is invalid; refusing resume",
      );
    spentUsd = Math.max(spentUsd, receipt.spentUsd);
  }
  return { done, spentUsd };
}
function summaryMarkdown(
  title: string,
  plan: Record<string, unknown>,
  results: EpisodeResult[],
  stopped?: string,
) {
  const scored = results.filter((item) => item.status !== "infrastructure");
  const passed = scored.filter((item) => item.score > 0).length;
  const cost = results.reduce((sum, item) => sum + item.costUsd, 0);
  const lines = [
    `# ${title}`,
    "",
    `- Model: ${plan.model}; limits: ${JSON.stringify(plan.limits)}; run cap $${plan.maxUsd}.`,
    `- Episodes: ${results.length} of ${(plan.tasks as string[]).length}; scored ${scored.length}; passed ${passed} (${scored.length ? Math.round((passed / scored.length) * 100) : 0} %); spend $${cost.toFixed(4)}${results.some((item) => item.usageEstimated) ? " (estimated: mock usage)" : ""}.`,
    ...(stopped ? [`- Stopped: ${stopped}`] : []),
    ...results
      .filter((item) => item.systemDialogs?.length)
      .map(
        (item) =>
          `- System dialog on screen at the end of ${item.task}: ${item.systemDialogs?.join("; ")}`,
      ),
    "",
    "| Task | Status | Score | Steps | Tool calls (errors) | Input / cache read / cache write / output tokens | Cost USD | Wall s |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (item) =>
        `| ${item.task} | ${item.status}${item.error ? ` (${item.error.slice(0, 80)})` : ""} | ${item.score} | ${item.steps} | ${item.toolCalls} (${item.toolErrors}) | ${item.usage.input} / ${item.usage.cacheRead} / ${item.usage.cacheWrite} / ${item.usage.output} | ${item.costUsd.toFixed(4)} | ${Math.round(item.wallMs / 100) / 10} |`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/** Runs the plan's unfinished episodes in order, one at a time, appending progress after each. */
export async function execute(options: {
  hostBuild: () => Promise<unknown>;
  directory: string;
  title: string;
  provider: Provider;
  model: ModelClient;
  tasks: (EpisodeTask & {
    prepare?: () => Promise<{
      task: EpisodeTask;
      cleanup: () => Promise<void>;
    }>;
  })[];
  limits: Limits;
  maxUsd: number;
  stopAfter?: number;
  allowTool?: (name: string) => boolean;
}) {
  const { directory, provider, model, limits } = options;
  await mkdir(directory, { recursive: true });
  const planPath = resolve(directory, "plan.json");
  const plan = existsSync(planPath)
    ? JSON.parse(await readFile(planPath, "utf8"))
    : {
        createdAt: new Date().toISOString(),
        provider: provider.name,
        model: model.model,
        client: model.name,
        limits,
        maxUsd: options.maxUsd,
        build: await options.hostBuild(),
        tasks: options.tasks.map((task) => task.id),
      };
  // Resuming with a wider selection (a pilot, then the suite) extends the recorded plan.
  const added = options.tasks
    .map((task) => task.id)
    .filter((id) => !(plan.tasks as string[]).includes(id));
  if (added.length) plan.tasks = [...plan.tasks, ...added];
  if (!existsSync(planPath) || added.length)
    await writeFile(planPath, JSON.stringify(plan, null, 2));
  const progress = await readProgress(directory);
  const budget: Budget = {
    spentUsd: progress.spentUsd,
    capUsd: options.maxUsd,
  };
  const results: EpisodeResult[] = [...progress.done.values()];
  let stopped: string | undefined;
  let ran = 0;
  for (const planned of options.tasks) {
    if (progress.done.has(planned.id)) continue;
    if (options.stopAfter !== undefined && ran >= options.stopAfter) {
      stopped = `--stop-after ${options.stopAfter}; resume with --resume ${directory}`;
      break;
    }
    if (budget.spentUsd >= budget.capUsd) {
      stopped = `run cost cap $${budget.capUsd} reached`;
      break;
    }
    let result: EpisodeResult | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const prepared = planned.prepare
        ? await planned.prepare()
        : { task: planned, cleanup: async () => {} };
      const episodeDir = resolve(
        directory,
        "episodes",
        planned.id,
        attempt === 1 ? "" : `attempt-${attempt}`,
      );
      let guest: Guest | undefined;
      try {
        guest = await provider.start(`${planned.id.slice(0, 8)}-${attempt}`);
        result = await runEpisode({
          task: prepared.task,
          guest,
          model,
          limits,
          budget,
          directory: episodeDir,
          allowTool: options.allowTool,
        });
      } catch (error) {
        result = {
          task: planned.id,
          status: "infrastructure",
          score: 0,
          steps: 0,
          toolCalls: 0,
          toolErrors: 0,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          usageEstimated: false,
          costUsd: 0,
          wallMs: 0,
          model: model.model,
          error: error instanceof Error ? error.message : String(error),
          finishedAt: new Date().toISOString(),
        };
        await mkdir(episodeDir, { recursive: true });
        await writeFile(
          resolve(episodeDir, "summary.json"),
          JSON.stringify(result, null, 2),
        );
      } finally {
        await guest?.dispose().catch(() => undefined);
        await prepared.cleanup().catch(() => undefined);
      }
      // An environment failure is retried once through the same provider; model outcomes never are.
      if (result.status !== "infrastructure") break;
    }
    if (!result) continue;
    ran++;
    results.push(result);
    await appendFile(
      resolve(directory, "progress.jsonl"),
      `${JSON.stringify(result)}\n`,
    );
    console.log(
      `${result.task}: ${result.status} score ${result.score} steps ${result.steps} $${result.costUsd.toFixed(4)} (run $${budget.spentUsd.toFixed(4)})`,
    );
    if (result.status === "run_cost_cap") {
      stopped = `run cost cap $${budget.capUsd} reached during ${result.task}`;
      break;
    }
  }
  await writeFile(
    resolve(directory, "summary.md"),
    summaryMarkdown(options.title, plan, results, stopped),
  );
  await writeFile(
    resolve(directory, "run-result.json"),
    JSON.stringify(
      {
        version: 1,
        maxUsd: options.maxUsd,
        // Includes spending in failed/retried attempts, not just the final episode rows.
        spentUsd: budget.spentUsd,
        episodes: results.length,
        infrastructureFailures: results.filter(
          (result) => result.status === "infrastructure",
        ).length,
        stopped,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ artifact: directory, episodes: results.length, stopped }),
  );
  return { results, stopped };
}
