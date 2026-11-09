import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type EpisodeResult,
  type EpisodeTask,
  type Limits,
  runEpisode,
} from "./agent.js";
import { type ModelClient, pricingProvenance } from "./models.js";
import type { Build } from "./product.js";
import {
  accountedModel,
  authorizedBenchmarkUsd,
  openAllowance,
  priorSpend,
  type SpendBudget,
} from "./spend.js";
import type { SkippedTask } from "./tasks.js";
import type { Guest, Provider } from "./vm.js";

// ---------------------------------------------------------------- progress
type Progress = { done: Map<string, EpisodeResult>; spentUsd: number };
async function readProgress(
  directory: string,
  runtime: Build["runtime"],
): Promise<Progress> {
  const text = await readFile(
    resolve(directory, "progress.jsonl"),
    "utf8",
  ).catch(() => "");
  if (text.trim() && !existsSync(resolve(directory, "spend-state.json")))
    throw new Error(
      "Legacy progress lacks a durable spend ledger; reconcile before resume",
    );
  const done = new Map<string, EpisodeResult>();
  let spentUsd = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const result = JSON.parse(line) as EpisodeResult;
    if (!Number.isFinite(result.costUsd) || result.costUsd < 0)
      throw new Error("Invalid prior model cost; refusing resume");
    done.set(result.task, result);
    spentUsd += result.costUsd;
  }
  // Final episode rows omit earlier infrastructure attempts. A completed run's receipt
  // retains their spending so a resumed run cannot spend the same allowance again.
  spentUsd = Math.max(
    spentUsd,
    await priorSpend(resolve(directory, "spend-state.json")),
  );
  const previous = resolve(directory, "run-result.json");
  if (existsSync(previous)) {
    const receipt = JSON.parse(await readFile(previous, "utf8"));
    if (
      receipt.version !== 2 ||
      receipt.runtime !== runtime ||
      receipt.spendComplete !== true ||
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
    ...((plan.excluded ?? []) as SkippedTask[]).map(
      (item) =>
        `- Not run (${item.source}): ${item.id}. ${item.reason}${item.decision ? ` ${item.decision}` : ""}`,
    ),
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
  hostBuild: () => Promise<Build>;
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
  /** Tasks left out of this run and why; recorded in the plan, summary and receipt. */
  excluded?: SkippedTask[];
  /** The shared benchmark ledger. Paid runs must pass it; no-model runs do not use it. */
  aggregateLedger?: string;
}) {
  const { directory, provider, model, limits } = options;
  const excluded = options.excluded ?? [];
  const build = await options.hostBuild();
  const runtime = build.runtime;
  await mkdir(directory, { recursive: true });
  const planPath = resolve(directory, "plan.json");
  const plan = existsSync(planPath)
    ? JSON.parse(await readFile(planPath, "utf8"))
    : {
        version: 2,
        runtime,
        build,
        pricing: pricingProvenance,
        createdAt: new Date().toISOString(),
        provider: provider.name,
        model: model.model,
        client: model.name,
        limits,
        maxUsd: options.maxUsd,
        tasks: options.tasks.map((task) => task.id),
      };
  if (
    plan.version !== 2 ||
    plan.runtime !== runtime ||
    !Number.isFinite(plan.maxUsd) ||
    plan.maxUsd <= 0
  )
    throw new Error(
      "Legacy or invalid run plan lacks verified spending; reconcile before resume",
    );
  if (Number(plan.maxUsd) < options.maxUsd)
    throw new Error("Resume cannot enlarge the original approved run budget");
  if (
    plan.model !== model.model ||
    plan.provider !== provider.name ||
    plan.client !== model.name
  )
    throw new Error("Resume model/provider differs from the approved plan");
  for (const key of [
    "runtime",
    "commit",
    "serverTree",
    "workerBuildId",
    "cliBuildId",
    "manifestSha256",
  ] as const) {
    if (plan.build?.[key] !== build[key])
      throw new Error(`Resume build identity changed: ${key}`);
  }
  if (
    JSON.stringify(plan.build?.guestNode ?? null) !==
    JSON.stringify(build.guestNode ?? null)
  ) {
    throw new Error("Resume guest interpreter changed");
  }
  // Resuming with a wider selection (a pilot, then the suite) extends the recorded plan.
  const added = options.tasks
    .map((task) => task.id)
    .filter((id) => !(plan.tasks as string[]).includes(id));
  if (added.length) plan.tasks = [...plan.tasks, ...added];
  const excludedChanged =
    JSON.stringify(plan.excluded ?? []) !== JSON.stringify(excluded);
  plan.excluded = excluded;
  if (!existsSync(planPath) || added.length || excludedChanged)
    await writeFile(planPath, JSON.stringify(plan, null, 2));
  const progress = await readProgress(directory, runtime);
  const allowance = options.aggregateLedger
    ? await openAllowance(options.aggregateLedger, directory, progress.spentUsd)
    : undefined;
  if (allowance) progress.spentUsd = allowance.ownSpentUsd;
  const capUsd = Math.min(
    options.maxUsd,
    allowance?.allowanceUsd ?? options.maxUsd,
  );
  const capLabel =
    capUsd < options.maxUsd
      ? `aggregate $${authorizedBenchmarkUsd} benchmark authorization (this run may reach $${capUsd})`
      : `run cost cap $${capUsd}`;
  const budget: SpendBudget = {
    spendComplete: true,
    ledgerPath: resolve(directory, "spend-state.json"),
    knownSpentUsd: progress.spentUsd,
    reservedUsd: 0,
    spentUsd: progress.spentUsd,
    capUsd,
    aggregate: options.aggregateLedger
      ? { path: options.aggregateLedger, run: directory }
      : undefined,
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
      stopped = `${capLabel} reached`;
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
      const cleanupErrors: string[] = [];
      try {
        guest = await provider.start(`${planned.id.slice(0, 8)}-${attempt}`);
        result = await runEpisode({
          task: prepared.task,
          guest,
          model: accountedModel(model, budget),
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
        try {
          await guest?.dispose();
        } catch (error) {
          cleanupErrors.push(`guest disposal: ${String(error)}`);
        }
        try {
          await prepared.cleanup();
        } catch (error) {
          cleanupErrors.push(`task cleanup: ${String(error)}`);
        }
      }
      if (cleanupErrors.length) {
        const knownSpentUsd = Math.max(budget.spentUsd, budget.knownSpentUsd);
        if (budget.spendComplete) budget.spentUsd = knownSpentUsd;
        await writeFile(
          resolve(episodeDir, "cleanup.json"),
          JSON.stringify(
            {
              outcome: "failed",
              errors: cleanupErrors,
              priorStatus: result.status,
              priorPassedGrader: result.passedGrader,
              spendComplete: budget.spendComplete,
              knownSpentUsd,
              reservedUsd: budget.reservedUsd,
            },
            null,
            2,
          ),
        );
        result = {
          ...result,
          status: "infrastructure",
          score: 0,
          passedGrader: undefined,
          error: [result.error, ...cleanupErrors].filter(Boolean).join(" | "),
        };
        await writeFile(
          resolve(episodeDir, "summary.json"),
          JSON.stringify(result, null, 2),
        );
        stopped = `Episode cleanup or integrity verification failed during ${planned.id}`;
        break;
      }
      // An environment failure is retried once through the same provider; model outcomes never are.
      if (result.status !== "infrastructure" || !budget.spendComplete) break;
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
    if (!budget.spendComplete) {
      stopped =
        "Model request spending is unresolved; reconcile before any retry or next family";
      break;
    }
    if (stopped) break;
    if (result.status === "run_cost_cap") {
      stopped = `${capLabel} reached during ${result.task}`;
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
        version: 2,
        runtime,
        build,
        pricing: pricingProvenance,
        spendComplete: budget.spendComplete,
        knownSpentUsd: Math.max(budget.spentUsd, budget.knownSpentUsd),
        reservedUsd: budget.reservedUsd,
        maxUsd: options.maxUsd,
        effectiveCapUsd: capUsd,
        aggregate: allowance
          ? {
              ledger: options.aggregateLedger,
              capUsd: authorizedBenchmarkUsd,
              otherSpentUsd: allowance.otherSpentUsd,
            }
          : undefined,
        excluded,
        // Includes spending in failed/retried attempts, not just the final episode rows.
        spentUsd: budget.spendComplete ? budget.spentUsd : null,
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
