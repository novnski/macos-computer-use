import { type Result, roles } from "./rust-capture-perf-protocol.js";

export function capturePerfReport(result: Result): string {
  const lines = [
    `# Rust capture performance: ${result.outcome}`,
    "",
    `Run: ${result.runId}`,
    `VM: ${JSON.stringify(result.vm)}`,
    `Started: ${result.startedAt}; finished: ${result.finishedAt ?? "incomplete"}`,
    "",
    "Two live rounds; three warmup pairs then twenty measured pairs per round. Pair order reverses in round two. Nearest-rank quantiles; gate calculations use unrounded values.",
    "",
    "| Product | Source commit | Server SHA-256 |",
    "| --- | --- | --- |",
  ];
  for (const role of roles) {
    const build = result.plan?.builds?.[role];
    lines.push(
      `| ${role} | ${build?.source?.commit ?? "unavailable"} | ${build?.products?.["mcu-server"]?.sha256 ?? "unavailable"} |`,
    );
  }
  const gate = result.gate;
  if (gate) {
    const number = (value: number) => value.toFixed(3);
    lines.push(
      "",
      "Forty measured captures per product; six warmups per product excluded from the budgets.",
      "",
      "| Product | Capture p50 / p95 ms | Text / non-image reply max bytes | RSS / footprint snapshot max bytes | Idle / interrupt wakeups per call p50 |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const role of roles) {
      const s = gate.summary[role];
      lines.push(
        `| ${role} | ${number(s.wallMs.p50)} / ${number(s.wallMs.p95)} | ${s.textBytes.max} / ${s.nonImageReplyBytes.max} | ${s.residentBytes.max} / ${s.footprintBytes.max} | ${s.packageIdleWakeups.p50} / ${s.interruptWakeups.p50} |`,
      );
    }
    lines.push(
      "",
      `Baseline round p50 spread: ${number(gate.baselineSpread * 100)}%; allowed: 5%. Stable: ${gate.stable}.`,
      `Budgets: pooled p50 +5%: ${gate.checks.p50}; both round p50s +5%: ${gate.checks.roundP50}; text metadata non-growth: ${gate.checks.textBytes}; non-image reply metadata non-growth: ${gate.checks.nonImageReplyBytes}.`,
    );
  }
  lines.push(
    "",
    "RSS and footprint are before/after snapshots of each identified embedded-engine server, not allocation totals or peak RSS. Wakeups are process counter deltas. mcu-app is verified but not launched. Runner/fixture accounting is separate; external capture services are excluded. p95/memory/wakeups have no pass threshold.",
  );
  if (result.errors.length)
    lines.push("", "Failures:", ...result.errors.map((error) => `- ${error}`));
  lines.push(
    "",
    "result.json contains all ordered samples, warmups, per-sample decoded pixel evidence, sources, pre/post build provenance, manifests, product hashes, target boot UUID, process identities, counters and gate calculations. A pending directory or missing result is incomplete evidence.",
    "",
  );
  return lines.join("\n");
}
