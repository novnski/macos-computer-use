// Metadata-only Markdown artifacts for the offline iteration controller.
import { type Analysis, layers } from "./iteration-plan.js";

const markdownText = (value: string) =>
  value.replace(/[\r\n|]/g, " ").replace(/[\\`*_{}[\]()#+.!<>-]/g, "\\$&");
const percent = (value: number | null) =>
  value === null ? "unavailable" : `${(value * 100).toFixed(1)}%`;
export function dashboard(result: Analysis): string {
  return [
    `# Benchmark iteration ${markdownText(result.round)}`,
    "",
    `Commit: ${result.commit}. Mode: ${result.mode}. Plan: ${result.planDigest}.`,
    "",
    `Decision: **${result.stop.recommendation}**. ${result.stop.reasons.join(" ")}`,
    "",
    "| Suite | Observed/planned | Passed | Invalid | Unreachable | Raw score | Valid score | Wilson 95% |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...result.scores.map(
      (row) =>
        `| ${markdownText(row.family)} | ${row.observed}/${row.planned} | ${row.passed} | ${row.invalid} | ${row.unreachable} | ${percent(row.rawRate)} | ${percent(row.validRate)} | ${row.wilson95?.map(percent).join(" to ") ?? "unavailable"} |`,
    ),
    "",
    `Paired valid tasks: ${result.comparison.paired}; newly passing: ${result.comparison.fixed.length}; newly failing: ${result.comparison.regressed.length}; comparable protocol: ${result.comparison.comparable}.`,
    `Spend: $${result.costUsd.toFixed(4)}. Iteration latency: ${result.iterationLatencyMs ?? "unavailable"} ms. Missing tasks: ${result.missingTasks.length}.`,
    `Correlated runner/infrastructure alerts: ${result.traceAlerts.length}. Nonterminal alerts do not establish a task cause.`,
    "",
    "| Failure classification | Tasks | High confidence |",
    "| --- | ---: | ---: |",
    ...[...layers, "needs_review"].map(
      (classification) =>
        `| ${classification} | ${result.triage.filter((row) => row.classification === classification).length} | ${result.triage.filter((row) => row.classification === classification && row.confidence === "high").length} |`,
    ),
    "",
    ...result.warnings.map((warning) => `- ${warning}`),
    "",
    "Issue batches are drafts in issues.json and issues.md. This controller never runs a lab command, sends a message, merges, stops a VM or handles a credential.",
    "",
  ].join("\n");
}
export function issueMarkdown(result: Analysis): string {
  return [
    `# Issue batch ${markdownText(result.round)} (UNSENT)`,
    "",
    ...result.issues.flatMap((issue) => [
      `## ${issue.id}: ${issue.classification} / ${markdownText(issue.code)}`,
      "",
      `Confidence: ${issue.confidence}. Phase: ${markdownText(issue.phase)}. Tasks: ${issue.tasks.map(markdownText).join(", ")}.`,
      `Expected: ${issue.expected.map(markdownText).join("; ")}.`,
      `Matching E2E suites: ${issue.verificationSuites.map(markdownText).join(", ")}.`,
      ...issue.evidence.map(
        (entry) =>
          `- ${markdownText(entry.task)}: ${markdownText(entry.observed)}; ${markdownText(entry.episode)}; requests ${entry.requestIds.map(markdownText).join(", ") || "unavailable"}; traces ${entry.artifacts.map(markdownText).join(", ") || "unavailable"}`,
      ),
      "",
    ]),
  ].join("\n");
}
