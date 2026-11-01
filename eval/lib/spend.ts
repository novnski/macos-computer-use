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
};
async function persist(
  budget: SpendBudget,
  spendComplete: boolean,
  knownSpentUsd: number,
  reservedUsd: number,
) {
  const temporary = `${budget.ledgerPath}.${randomUUID()}.partial`;
  await writeFile(
    temporary,
    `${JSON.stringify({ version: 1, spendComplete, knownSpentUsd, reservedUsd, capUsd: budget.capUsd })}\n`,
    { flag: "wx", mode: 0o600 },
  );
  await rename(temporary, budget.ledgerPath);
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
      const cost = costOf(model.model, reply.usage);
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
