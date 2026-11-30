// Performance gate for e2e/bench.ts results (docs/features/evaluation.md, "Performance gate").
// Compares a candidate bench result with a baseline and lists every budget check; any breach fails.
// The checks run in `mcu-dev perf-gate`; this module keeps the gate's types, budgets and call.
import { offlineNative } from "../eval/lib/offline-native.js";

type Profile = "claudeCode" | "codex" | "executor";
type Sample = {
  scenario: string;
  iteration: number;
  warmup: boolean;
  ok: boolean;
  wallMs: number;
  structuredBytes: number;
  tokens: { content: number };
  visible?: Record<Profile, { tokens: number }>;
};
type Task = {
  mode: string;
  warmup: boolean;
  wallMs: number;
  passed: boolean;
};
export type BenchResult = {
  label: string;
  startedAt: string;
  repeat: number;
  environment: Record<string, unknown>;
  scenarios: {
    scenario: string;
    status: string;
    load?: { before: number; after: number };
  }[];
  samples: Sample[];
  tasks: Task[];
  schema?: { tools: number; totalBytes: number };
};
export type Budgets = {
  actionP50Ms: number;
  actionP95Ms: number;
  /** Allowance on "no slower" checks only (observe, screenshot, task wall time). */
  noise: number;
  toolsListBytes: number;
};
export const defaultBudgets: Budgets = {
  actionP50Ms: 10,
  actionP95Ms: 25,
  noise: 0.05,
  toolsListBytes: 45000,
};
type Row = {
  check: string;
  baseline: string;
  candidate: string;
  budget: string;
  result: "pass" | "FAIL" | "n/a";
  note?: string;
};

export function gate(
  baseline: BenchResult,
  candidate: BenchResult,
  budgets: Budgets = defaultBudgets,
): { rows: Row[]; failed: number; markdown: string } {
  // Each result goes as this runtime's own JSON text and each budget as String(number), so NaN,
  // key order and lone surrogate halves reach the gate and come back as JavaScript built them.
  const request = {
    baseline: JSON.stringify(baseline),
    candidate: JSON.stringify(candidate),
    budgets: {
      actionP50Ms: String(budgets.actionP50Ms),
      actionP95Ms: String(budgets.actionP95Ms),
      noise: String(budgets.noise),
      toolsListBytes: String(budgets.toolsListBytes),
    },
  };
  const reply = JSON.parse(offlineNative<string>("perf-gate", request));
  if (!reply.sort) return reply;
  // Two or more values that are not numbers: their order is this engine's, so sort them here with
  // the comparator the gate always used, and let the gate take them back.
  const sorted = (reply.sort as unknown[][]).map((list) =>
    list.sort((a, b) => (a as number) - (b as number)),
  );
  return JSON.parse(
    offlineNative<string>("perf-gate", {
      ...request,
      sorted: JSON.stringify(sorted),
    }),
  );
}
