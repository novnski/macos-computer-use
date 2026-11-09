// Failure inventory: hidden SDK retries, a lost billable response, process death mid-request,
// stale receipts on resume, and infrastructure retries must never create a fresh allowance.
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { Budget } from "./agent.js";
import { costOf, type ModelClient, worstCaseCost } from "./models.js";

export type SpendBudget = Budget & {
  spendComplete: boolean;
  ledgerPath: string;
  knownSpentUsd: number;
  reservedUsd: number;
  aggregate?: { path: string; run: string };
};

// ---------------------------------------------------------------- the shared $25 ledger
// One file across families, commands, worktrees and retries; failure inventory and rules are in
// docs/features/evaluation-spend-ledger.md. The VM workflow lease serializes its writers.
export const authorizedBenchmarkUsd = 25;
const productionLedger = "/Volumes/iulianT7/mcu-vm/benchmark-spend-ledger.json";
type RunEntry = {
  spendComplete: boolean;
  knownSpentUsd: number;
  reservedUsd: number;
  updatedAt: string;
};
type Ledger = {
  version: 1;
  capUsd: number;
  reconciledPriorUsd: number;
  reconciledNote: string;
  createdAt: string;
  runs: Record<string, RunEntry>;
};
const validUsd = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function benchmarkLedgerPath() {
  const override = process.env.MACOS_COMPUTER_USE_BENCHMARK_LEDGER;
  if (!override) return productionLedger;
  if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
    throw new Error("The benchmark ledger path can only change in a test VM");
  return override;
}
async function writeAtomically(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.partial`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, path);
}
export async function readLedger(path: string): Promise<Ledger> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        `No benchmark spend ledger at ${path}; no paid run may start. Reconcile prior spending, then run: bun eval/runner.ts spend --init --reconciled-usd <dollars> --note <what was checked>`,
      );
    throw error;
  }
  const ledger = JSON.parse(raw) as Ledger;
  if (
    ledger.version !== 1 ||
    ledger.capUsd !== authorizedBenchmarkUsd ||
    !validUsd(ledger.reconciledPriorUsd) ||
    typeof ledger.runs !== "object" ||
    ledger.runs === null ||
    !Object.values(ledger.runs).every(
      (run) =>
        typeof run.spendComplete === "boolean" &&
        validUsd(run.knownSpentUsd) &&
        validUsd(run.reservedUsd),
    )
  )
    throw new Error(`Invalid benchmark spend ledger at ${path}`);
  return ledger;
}
export async function initLedger(path: string, usd: number, note: string) {
  if (!validUsd(usd) || !note.trim())
    throw new Error(
      "--init needs --reconciled-usd <dollars> and --note <text>",
    );
  const ledger: Ledger = {
    version: 1,
    capUsd: authorizedBenchmarkUsd,
    reconciledPriorUsd: usd,
    reconciledNote: note,
    createdAt: new Date().toISOString(),
    runs: {},
  };
  // wx: an existing ledger is never replaced, including by a second --init.
  await writeFile(path, `${JSON.stringify(ledger, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
}
export function ledgerStatus(ledger: Ledger) {
  const runs = Object.entries(ledger.runs);
  const spentUsd =
    ledger.reconciledPriorUsd +
    runs.reduce((sum, [, run]) => sum + run.knownSpentUsd, 0);
  return {
    capUsd: ledger.capUsd,
    reconciledPriorUsd: ledger.reconciledPriorUsd,
    spentUsd,
    remainingUsd: Math.max(0, ledger.capUsd - spentUsd),
    unresolved: runs.filter(([, run]) => !run.spendComplete).map(([id]) => id),
    runs: ledger.runs,
  };
}
async function recordRun(
  aggregate: NonNullable<SpendBudget["aggregate"]>,
  spendComplete: boolean,
  knownSpentUsd: number,
  reservedUsd: number,
) {
  const ledger = await readLedger(aggregate.path);
  ledger.runs[aggregate.run] = {
    spendComplete,
    knownSpentUsd,
    reservedUsd,
    updatedAt: new Date().toISOString(),
  };
  await writeAtomically(aggregate.path, ledger);
}
/** Refuses on any unresolved run; returns what this run may spend in total, its prior spend included. */
export async function openAllowance(
  path: string,
  run: string,
  ownSpentUsd: number,
) {
  const status = ledgerStatus(await readLedger(path));
  if (status.unresolved.length)
    throw new Error(
      `Unresolved model spending in ${status.unresolved.join(", ")}; reconcile it before any paid run`,
    );
  const recorded = status.runs[run]?.knownSpentUsd ?? 0;
  const own = Math.max(recorded, ownSpentUsd);
  if (own > recorded) await recordRun({ path, run }, true, own, 0);
  return {
    ownSpentUsd: own,
    otherSpentUsd: status.spentUsd - recorded,
    allowanceUsd: status.capUsd - (status.spentUsd - recorded),
  };
}

async function persist(
  budget: SpendBudget,
  spendComplete: boolean,
  knownSpentUsd: number,
  reservedUsd: number,
) {
  // Pending reaches the shared ledger first and settled reaches it last, so any failure in
  // between leaves the total unresolved rather than understated.
  if (budget.aggregate && !spendComplete)
    await recordRun(budget.aggregate, false, knownSpentUsd, reservedUsd);
  const temporary = `${budget.ledgerPath}.${randomUUID()}.partial`;
  await writeFile(
    temporary,
    `${JSON.stringify({ version: 1, spendComplete, knownSpentUsd, reservedUsd, capUsd: budget.capUsd })}\n`,
    { flag: "wx", mode: 0o600 },
  );
  await rename(temporary, budget.ledgerPath);
  if (budget.aggregate && spendComplete)
    await recordRun(budget.aggregate, true, knownSpentUsd, reservedUsd);
}
export async function priorSpend(path: string) {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const state = JSON.parse(raw);
  if (
    state.version !== 1 ||
    state.spendComplete !== true ||
    !Number.isFinite(state.knownSpentUsd) ||
    state.knownSpentUsd < 0
  )
    throw new Error(
      "A previous model request has unresolved spending; reconcile its receipt before any retry",
    );
  return state.knownSpentUsd as number;
}
export function accountedModel(
  model: ModelClient,
  budget: SpendBudget,
): ModelClient {
  let priorKey: string | undefined;
  let priorReservation: number | undefined;
  const reserve = async (request: Parameters<ModelClient["complete"]>[0]) => {
    const key = JSON.stringify(request);
    if (key === priorKey && priorReservation !== undefined)
      return priorReservation;
    if (!model.reservation && !["mock", "no-agent"].includes(model.name))
      throw new Error(
        "A paid model must provide a verifiable pre-call reservation",
      );
    const value = model.reservation
      ? await model.reservation(request)
      : worstCaseCost(model.model, request);
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Invalid model reservation; no paid request was sent");
    priorKey = key;
    priorReservation = value;
    return value;
  };
  return {
    name: model.name,
    get model() {
      return model.model;
    },
    body: (request) => model.body(request),
    reservation: reserve,
    async complete(request) {
      if (!budget.spendComplete)
        throw new Error(
          "Model spending is unresolved; no automatic retry is permitted",
        );
      const reservation = await reserve(request);
      if (budget.spentUsd + reservation > budget.capUsd)
        throw new Error("Model reservation exceeds aggregate budget");
      budget.spendComplete = false;
      budget.reservedUsd = reservation;
      await persist(budget, false, budget.spentUsd, reservation);
      // Exactly one SDK attempt. On failure the durable pending state remains; never infer $0.
      const reply = await model.complete(request);
      for (const count of Object.values(reply.usage))
        if (!Number.isSafeInteger(count) || count < 0)
          throw new Error(
            "Model returned invalid usage; spending is unresolved",
          );
      if (model.name === "anthropic" && reply.inferenceGeo === undefined) {
        throw new Error(
          "Response inference geography is unverified; spending is unresolved",
        );
      }
      const cost = costOf(model.model, reply.usage, reply.inferenceGeo);
      if (!Number.isFinite(cost) || cost < 0)
        throw new Error("Model returned invalid cost; spending is unresolved");
      budget.knownSpentUsd = budget.spentUsd + cost;
      await persist(budget, true, budget.knownSpentUsd, 0);
      budget.spendComplete = true;
      budget.reservedUsd = 0;
      // runEpisode debits the same Budget immediately after the reply, once, using this usage.
      return reply;
    },
  };
}
