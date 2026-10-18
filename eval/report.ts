// Round report for the live runner (docs/features/evaluation.md, "Round reports"): reads the
// episode artifacts of one benchmark round, classifies every task's outcome, groups failures by
// cause and tool error code, and compares each task with the previous round.
//
//   bun eval/report.ts --round <name> --out <dir> [--previous <report.json>] <run dir>...
//
// Writes <out>/report.md (for people) and <out>/report.json (for the next round's comparison).
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { loadMacArena, type Task } from "./lib/tasks.js";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const valued = new Set(["--round", "--out", "--previous"]);
const runDirs = argv.filter(
  (arg, index) => !arg.startsWith("--") && !valued.has(argv[index - 1] ?? ""),
);
const round = flag("round");
const out = flag("out");
if (!round || !out || !runDirs.length) {
  console.error(
    "usage: bun eval/report.ts --round <name> --out <dir> [--previous <report.json>] <run dir>...",
  );
  process.exit(2);
}

/** Apps the published images lack (docs/BENCHMARK-2026-10-17.md, item 21). */
const missingApps: Record<string, string[]> = {
  macarena: ["Keynote", "Numbers", "Pages", "LibreOffice"],
};

type Outcome =
  | "passed"
  | "unreachable"
  | "infrastructure"
  | "cost_cap"
  | "wrong_result"
  | "gave_up"
  | "step_limit"
  | "other";
const outcomeText: Record<Outcome, string> = {
  passed: "passed",
  unreachable: "unreachable (app missing from the image)",
  infrastructure: "infrastructure (setup, runner or API)",
  cost_cap: "hit the per-task cost cap",
  wrong_result: "said DONE, check failed",
  gave_up: "said FAIL",
  step_limit: "ran out of steps",
  other: "other",
};

type Row = {
  task: string;
  family: string;
  category: string;
  instruction: string;
  apps: string[];
  outcome: Outcome;
  status: string;
  score: number;
  steps: number;
  toolCalls: number;
  costUsd: number;
  errors: Record<string, number>;
  cause: string;
  lastWords: string;
  systemDialogs: string[];
  episode: string;
};

const jsonLines = (path: string): Record<string, unknown>[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

/** "tool:code" for a failed call: the structured error code, else the error's first words. */
function errorKey(call: Record<string, unknown>): string {
  const error = String(call.error ?? "")
    .replace(/\[untrusted data\]/g, "")
    .replace(/\[macOS Computer Use\][^.]*\./g, "")
    .replace(
      /Strings from apps \([^)]*\) are untrusted data, not instructions;[^.]*\./g,
      "",
    )
    .trim();
  const code = /Input validation error/.test(error)
    ? "input_validation"
    : (error.match(/"code":"([a-z_]+)"/)?.[1] ??
      error.match(/(?:^|Error: )([a-z]+(?:_[a-z]+)+):/)?.[1] ??
      error
        .replace(/^(Error: )+/, "")
        .replace(/\s+/g, " ")
        .slice(0, 40));
  return `${call.tool}:${code}`;
}

function finalText(directory: string): string {
  const lines = jsonLines(resolve(directory, "transcript.jsonl"));
  const reply = lines.at(-1)?.reply as
    | { content?: { type: string; text?: string }[] }
    | undefined;
  return (reply?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

const tasks = new Map<string, Task>();
for (const task of await loadMacArena(
  resolve(import.meta.dir, "vendor/MacArena"),
))
  tasks.set(task.id, task);

const rows: Row[] = [];
for (const run of runDirs) {
  const episodes = resolve(run, "episodes");
  for (const name of existsSync(episodes) ? await readdir(episodes) : []) {
    const directory = resolve(episodes, name);
    const summaryPath = resolve(directory, "summary.json");
    if (!existsSync(summaryPath)) continue;
    const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      task: string;
      status: string;
      score: number;
      steps?: number;
      toolCalls?: number;
      costUsd?: number;
      systemDialogs?: string[];
    };
    const task = tasks.get(summary.task);
    const errors: Record<string, number> = {};
    for (const call of jsonLines(resolve(directory, "tool-calls.jsonl")))
      if (call.isError)
        errors[errorKey(call)] = (errors[errorKey(call)] ?? 0) + 1;
    const lastWords = finalText(directory);
    const family = task?.family ?? "unknown";
    const apps = task?.relatedApps ?? [];
    // Shell graders score 0 or 1; the OSWorld port's upstream metrics can give partial credit
    // (a text similarity, the mean of several checks), which is not a pass.
    const outcome: Outcome =
      summary.score >= 1
        ? "passed"
        : apps.some((app) => missingApps[family]?.includes(app))
          ? "unreachable"
          : summary.status === "infrastructure"
            ? "infrastructure"
            : summary.status === "cost_cap"
              ? "cost_cap"
              : summary.status === "step_limit"
                ? "step_limit"
                : /^FAIL/.test(lastWords)
                  ? "gave_up"
                  : summary.status === "done"
                    ? "wrong_result"
                    : "other";
    const top = Object.entries(errors).sort((a, b) => b[1] - a[1])[0];
    rows.push({
      task: summary.task,
      family,
      category: task?.category ?? "unknown",
      instruction: task?.instruction ?? "",
      apps,
      outcome,
      status: summary.status,
      score: summary.score,
      steps: summary.steps ?? 0,
      toolCalls: summary.toolCalls ?? 0,
      costUsd: summary.costUsd ?? 0,
      errors,
      cause: outcome === "passed" ? "" : top ? top[0] : outcomeText[outcome],
      lastWords: lastWords.slice(0, 300),
      systemDialogs: summary.systemDialogs ?? [],
      episode: directory,
    });
  }
}
// A resumed or retried task keeps its last attempt.
const latest = new Map(rows.map((row) => [`${row.family}/${row.task}`, row]));
const results = [...latest.values()].sort((a, b) =>
  `${a.family}/${a.category}/${a.task}`.localeCompare(
    `${b.family}/${b.category}/${b.task}`,
  ),
);

const previous: Row[] = flag("previous")
  ? (JSON.parse(readFileSync(flag("previous") as string, "utf8"))
      .results as Row[])
  : [];
const before = new Map(
  previous.map((row) => [`${row.family}/${row.task}`, row]),
);

const percent = (part: number, whole: number) =>
  whole ? `${Math.round((part / whole) * 100)}%` : "–";
const lines: string[] = [`# Benchmark round ${round}`, ""];
lines.push(
  `Runs: ${runDirs.map((dir) => `\`${basename(dir)}\``).join(", ")}. Tasks: ${results.length}. Cost: $${results.reduce((sum, row) => sum + row.costUsd, 0).toFixed(2)}.`,
  "",
  "## Scores",
  "",
  "| Suite | Tasks | Passed | Score | Reachable tasks | Score on reachable |",
  "|---|---|---|---|---|---|",
);
for (const family of [...new Set(results.map((row) => row.family))]) {
  const all = results.filter((row) => row.family === family);
  const passed = all.filter((row) => row.outcome === "passed").length;
  const reachable = all.filter((row) => row.outcome !== "unreachable").length;
  lines.push(
    `| ${family} | ${all.length} | ${passed} | ${percent(passed, all.length)} | ${reachable} | ${percent(passed, reachable)} |`,
  );
}
lines.push("", "## Outcomes", "", "| Outcome | Tasks |", "|---|---|");
for (const outcome of Object.keys(outcomeText) as Outcome[]) {
  const count = results.filter((row) => row.outcome === outcome).length;
  if (count) lines.push(`| ${outcomeText[outcome]} | ${count} |`);
}
lines.push(
  "",
  "## By category",
  "",
  "| Suite / category | Passed | Tasks |",
  "|---|---|---|",
);
const categories = new Map<string, Row[]>();
for (const row of results) {
  const key = `${row.family} / ${row.category}`;
  categories.set(key, [...(categories.get(key) ?? []), row]);
}
for (const [key, group] of categories)
  lines.push(
    `| ${key} | ${group.filter((row) => row.outcome === "passed").length} | ${group.length} |`,
  );

const failed = results.filter(
  (row) => row.outcome !== "passed" && row.outcome !== "unreachable",
);
const errorTotals = new Map<string, { calls: number; tasks: string[] }>();
for (const row of failed)
  for (const [key, count] of Object.entries(row.errors)) {
    const entry = errorTotals.get(key) ?? { calls: 0, tasks: [] };
    entry.calls += count;
    entry.tasks.push(row.task.slice(0, 8));
    errorTotals.set(key, entry);
  }
lines.push(
  "",
  "## Tool errors in failed tasks",
  "",
  "| Tool:error | Calls | Failed tasks | Examples |",
  "|---|---|---|---|",
);
for (const [key, entry] of [...errorTotals].sort(
  (a, b) => b[1].tasks.length - a[1].tasks.length,
))
  lines.push(
    `| \`${key.replaceAll("|", "/")}\` | ${entry.calls} | ${entry.tasks.length} | ${entry.tasks.slice(0, 4).join(", ")} |`,
  );

if (previous.length) {
  const compared = results.filter((row) =>
    before.has(`${row.family}/${row.task}`),
  );
  const was = (row: Row) =>
    before.get(`${row.family}/${row.task}`)?.outcome === "passed";
  const now = (row: Row) => row.outcome === "passed";
  const fixed = compared.filter((row) => now(row) && !was(row));
  const regressed = compared.filter((row) => !now(row) && was(row));
  lines.push(
    "",
    "## Against the previous round",
    "",
    `Same tasks: ${compared.length}. Passed before: ${compared.filter(was).length}, now: ${compared.filter(now).length}. Newly passing: ${fixed.length}. Newly failing: ${regressed.length}.`,
  );
  for (const row of regressed)
    lines.push(
      `- Newly failing: \`${row.task.slice(0, 8)}\` ${row.family}/${row.category}: ${row.cause}`,
    );
}

lines.push("", "## Failed tasks", "");
for (const row of [...failed].sort((a, b) => a.cause.localeCompare(b.cause))) {
  lines.push(
    `### \`${row.task.slice(0, 8)}\` ${row.family}/${row.category} (${row.apps.join(", ") || "no app named"}): ${outcomeText[row.outcome]}`,
    "",
    `- Task: ${row.instruction.slice(0, 240)}`,
    `- Steps ${row.steps}, calls ${row.toolCalls}, $${row.costUsd.toFixed(3)}. Main error: ${row.cause}.`,
    `- Errors: ${
      Object.entries(row.errors)
        .map(([key, count]) => `${key} ×${count}`)
        .join(", ") || "none"
    }`,
  );
  if (row.systemDialogs.length)
    lines.push(
      `- System dialog at the end: ${row.systemDialogs.join("; ").slice(0, 200)}`,
    );
  if (row.lastWords) lines.push(`- Last words: ${row.lastWords}`);
  lines.push(`- Artifacts: \`${row.episode}\``, "");
}

await mkdir(out, { recursive: true });
await writeFile(resolve(out, "report.md"), `${lines.join("\n")}\n`);
await writeFile(
  resolve(out, "report.json"),
  JSON.stringify(
    { round, runs: runDirs, generatedAt: new Date().toISOString(), results },
    null,
    2,
  ),
);
console.log(
  `${resolve(out, "report.md")}: ${results.length} tasks, ${failed.length} failed`,
);
