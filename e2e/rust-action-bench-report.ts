// Human-readable companion to the complete per-sample Rust action benchmark JSON.
import type { PerfResult, Stats } from "./rust-action-perf-gate.js";

export function actionPerfReport(result: PerfResult): string {
  const { metadata } = result;
  const lines = [
    `# Rust action performance (${result.outcome})`,
    "",
    `Commit: \`${metadata.git.commit}\` (${metadata.role}, ${metadata.git.branch}${metadata.git.dirty ? ", dirty" : ""})`,
    `VM: ${metadata.vm.id}, macOS ${metadata.vm.os} (${metadata.vm.build}), ${metadata.vm.arch}`,
    `Created: ${result.createdAt}`,
    `Build provenance: ${metadata.build.manifestPath} (version ${metadata.build.manifestVersion}, verified ${metadata.build.verified}, host build ${metadata.build.wallMs} ms)`,
    "",
    "One warmup and twenty measured actions per scenario. Timings are milliseconds; p50/p95 use nearest rank.",
    "A passing run proves sample integrity. Compare it with a fresh main run using rust-action-perf-gate.ts for speed budgets.",
    "",
    "| Scenario | Valid measured | Wall p50/p95/max | Dispatch p50/p95/max | Settle p50/p95/max |",
    "| --- | ---: | --- | --- | --- |",
  ];
  const format = (value: Stats | null) =>
    value ? `${value.p50}/${value.p95}/${value.max}` : "unavailable";
  for (const scenario of result.scenarios) {
    const rows = result.samples.filter(
      (row) => row.scenario === scenario && !row.warmup,
    );
    const summary = result.summary[scenario];
    lines.push(
      `| ${scenario} | ${rows.filter((row) => row.ok).length}/20 | ${format(summary?.wallMs ?? null)} | ${format(summary?.dispatchMs ?? null)} | ${format(summary?.settleMs ?? null)} |`,
    );
  }
  if (metadata.role === "main") {
    const returned = result.samples.filter(
      (row) =>
        !row.warmup &&
        row.ok &&
        (row.scenario === "immediate" || row.scenario === "delayed"),
    );
    lines.push(
      "",
      `Legacy returned generation: ${returned.filter((row) => row.fixture.returnedMatchesGeneration === true).length} matched; ${returned.filter((row) => row.fixture.returnedMatchesGeneration === false).length} stale; ${returned.filter((row) => row.fixture.returnedMatchesGeneration === null).length} unavailable (measured immediate/delayed).`,
    );
  }
  const later = result.summary["hung-later"]?.faultCoverage;
  lines.push(
    "",
    `Hung-later read coverage: ${later?.actualMeasured ?? 0}/20 actual stalls; ${later?.safeCapMeasured ?? 0}/20 safe caps; ${later?.earlyAuthorityMeasured ?? 0}/20 early authority; ${later?.otherMeasured ?? 0}/20 other. ${metadata.role === "candidate" ? "At least 10 actual stalls required." : "Legacy baseline is observational."}`,
  );
  if (result.failure) lines.push("", `Failure: ${result.failure}`);
  const failed = result.samples.filter((row) => !row.ok);
  if (failed.length) {
    lines.push("", "## Failed samples", "");
    for (const row of failed)
      lines.push(
        `- ${row.scenario} #${row.iteration}${row.warmup ? " (warmup)" : ""}: ${row.error ?? "missing result"}`,
      );
  }
  lines.push(
    "",
    "Full timings, outcomes, fixture generations and delivery are in result.json.",
    "",
  );
  return lines.join("\n");
}
