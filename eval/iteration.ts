// RM-085 offline controller. It never executes supplied commands or imports the live runner.
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  type Analysis,
  analyze,
  dashboard,
  hash,
  issueMarkdown,
  makePlan,
  newState,
  type Plan,
  parseEvents,
  type Reference,
  type State,
  validatePlan,
  validateReport,
  validateTraces,
} from "./lib/iteration.js";

const usage = `Offline benchmark iteration (no lab, model, shell or credentials):
  bun eval/iteration.ts plan --input request.json [--previous report.json] --out plan.json
  bun eval/iteration.ts analyze --plan plan.json --report report.json --state state.json --out DIR
      [--traces normalized.jsonl] [--history analysis.json ...] [--elapsed-ms N]
  bun eval/iteration.ts events --plan plan.json --state state.json --log watcher.log
  bun eval/iteration.ts status --plan plan.json --state state.json
  bun eval/iteration.ts commands --plan plan.json
Plans and analysis bundles are immutable. Status, event cursors and completed tasks resume
through an atomic checkpoint. Commands only prints the operator-supplied argv; it never runs it.`;
const maxInputBytes = 16 * 1024 * 1024;
const args = process.argv.slice(2);
const command = args.shift();
const flags = new Map<string, string[]>();
const supported: Record<string, string[]> = {
  plan: ["input", "previous", "out"],
  analyze: [
    "plan",
    "report",
    "state",
    "out",
    "traces",
    "history",
    "elapsed-ms",
  ],
  events: ["plan", "state", "log"],
  status: ["plan", "state"],
  commands: ["plan"],
};
function option(name: string, required = false): string | undefined {
  const values = flags.get(name);
  if (required && !values?.length) throw new Error(`--${name} is required`);
  return values?.[0];
}
function path(name: string): string {
  return resolve(option(name, true) as string);
}
async function load(
  file: string,
): Promise<{ text: string; reference: Reference }> {
  if ((await stat(file)).size > maxInputBytes)
    throw new Error(`input exceeds ${maxInputBytes} bytes: ${file}`);
  const text = await readFile(file, "utf8");
  return { text, reference: { path: file, sha256: hash(text) } };
}
async function jsonInput(file: string) {
  const loaded = await load(file);
  return {
    value: JSON.parse(loaded.text) as unknown,
    reference: loaded.reference,
  };
}
const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
async function immutable(file: string, text: string, allowIdentical = false) {
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      !allowIdentical ||
      (await readFile(file, "utf8")) !== text
    )
      throw new Error(`refusing to replace immutable artifact: ${file}`);
  }
}
async function withState<T>(
  file: string,
  plan: Plan,
  operation: (state: State) => Promise<T>,
): Promise<T> {
  await mkdir(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  try {
    await mkdir(lock);
  } catch {
    throw new Error(
      `state locked: ${lock}; inspect its owner before removing a stale lock`,
    );
  }
  try {
    await writeFile(
      resolve(lock, "owner.json"),
      serialize({ pid: process.pid, planDigest: plan.digest }),
      { flag: "wx", mode: 0o600 },
    );
    const state = existsSync(file)
      ? ((await jsonInput(file)).value as State)
      : newState(plan);
    if (
      state.schemaVersion !== 1 ||
      state.planDigest !== plan.digest ||
      !Array.isArray(state.completedTasks) ||
      !state.completedTasks.every((key) => plan.tasks.includes(key)) ||
      !Array.isArray(state.events) ||
      !state.cursors ||
      typeof state.cursors !== "object"
    )
      throw new Error(
        "state does not belong to this plan or has an invalid schema",
      );
    const result = await operation(state);
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, serialize(state), { flag: "wx", mode: 0o600 });
    try {
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
    return result;
  } finally {
    await rm(resolve(lock, "owner.json"), { force: true });
    await rm(lock, { recursive: true });
  }
}

try {
  if (command === "--help" || command === "help" || !command) {
    console.log(usage);
    process.exit(0);
  }
  if (!supported[command]) throw new Error(`unknown command: ${command}`);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (
      !flag?.startsWith("--") ||
      !supported[command].includes(flag.slice(2)) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error(`invalid option/value: ${flag}`);
    const name = flag.slice(2);
    if (flags.has(name) && name !== "history")
      throw new Error(`duplicate --${name}`);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  if (command === "plan") {
    const input = await jsonInput(path("input"));
    const prior = option("previous")
      ? await jsonInput(resolve(option("previous") as string))
      : undefined;
    const plan = makePlan(
      input.value,
      prior
        ? { report: validateReport(prior.value), reference: prior.reference }
        : undefined,
    );
    await immutable(path("out"), serialize(plan));
    console.log(
      serialize({
        ok: true,
        plan: path("out"),
        digest: plan.digest,
        tasks: plan.tasks.length,
        execution: "manual-only",
      }),
    );
  } else {
    const plan = validatePlan((await jsonInput(path("plan"))).value);
    if (command === "commands") {
      console.log(
        serialize({
          dryRun: true,
          planDigest: plan.digest,
          commands: plan.commands,
        }),
      );
    } else if (command === "status") {
      const status = await withState(path("state"), plan, async (state) => ({
        ok: true,
        planDigest: plan.digest,
        status: state.status,
        attention: state.attention,
        completed: state.completedTasks.length,
        missingCount: plan.tasks.filter(
          (task) => !state.completedTasks.includes(task),
        ).length,
        missingTasks: plan.tasks
          .filter((task) => !state.completedTasks.includes(task))
          .slice(0, 20),
        analysis: state.analysis ?? null,
        events: state.events.length,
        next: "Observe live state, then choose an explicit command from the immutable plan. No command was executed.",
      }));
      console.log(serialize(status));
    } else if (command === "events") {
      const log = await load(path("log"));
      const result = await withState(path("state"), plan, async (state) => {
        const events = parseEvents(state, path("log"), log.text);
        return {
          ok: true,
          newEvents: events.length,
          events: events.slice(-20),
          omitted: Math.max(0, events.length - 20),
          attention: state.attention,
        };
      });
      console.log(serialize(result));
    } else if (command === "analyze") {
      const report = await jsonInput(path("report"));
      const traceFile = option("traces")
        ? await load(resolve(option("traces") as string))
        : undefined;
      const traces = validateTraces(
        (traceFile?.text ?? "")
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line) as unknown),
      );
      const prior = plan.previous
        ? await jsonInput(plan.previous.path)
        : undefined;
      if (prior && prior.reference.sha256 !== plan.previous?.sha256)
        throw new Error("previous report changed after the plan was created");
      const historyInputs = await Promise.all(
        (flags.get("history") ?? []).map((file) => jsonInput(resolve(file))),
      );
      const elapsedMs = Number(option("elapsed-ms") ?? 0);
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0)
        throw new Error("--elapsed-ms must be a finite non-negative number");
      const result = analyze(
        plan,
        validateReport(report.value),
        traces,
        prior ? validateReport(prior.value) : undefined,
        historyInputs.map((input) => input.value as Analysis),
        {
          report: report.reference,
          traces: traceFile?.reference,
          previous: prior?.reference,
          history: historyInputs.map((input) => input.reference),
        },
        elapsedMs,
      );
      const folder = path("out");
      await withState(path("state"), plan, async (state) => {
        if (
          state.completedTasks.some(
            (task) => !result.completedTasks.includes(task),
          )
        )
          throw new Error(
            "report lost completed tasks; observe before resuming",
          );
        const artifacts: Record<string, string> = {
          "analysis.json": serialize(result),
          "dashboard.md": dashboard(result),
          "issues.json": serialize({
            round: result.round,
            planDigest: plan.digest,
            sent: false,
            issues: result.issues,
          }),
          "issues.md": issueMarkdown(result),
        };
        for (const [name, text] of Object.entries(artifacts))
          await immutable(resolve(folder, name), text, true);
        await immutable(
          resolve(folder, "manifest.json"),
          serialize({
            schemaVersion: 1,
            planDigest: plan.digest,
            analysisDigest: result.digest,
            files: Object.fromEntries(
              Object.entries(artifacts).map(([name, text]) => [
                name,
                hash(text),
              ]),
            ),
          }),
          true,
        );
        state.completedTasks = result.completedTasks;
        state.status = result.complete ? "complete" : "in_progress";
        state.attention ||= [
          "stop_for_infrastructure",
          "review_regressions",
          "stop_budget",
        ].includes(result.stop.recommendation);
        state.analysis = {
          path: resolve(folder, "analysis.json"),
          sha256: hash(artifacts["analysis.json"]),
        };
      });
      console.log(
        serialize({
          ok: true,
          analysis: resolve(folder, "analysis.json"),
          digest: result.digest,
          decision: result.stop.recommendation,
          completed: result.completedTasks.length,
          missing: result.missingTasks.length,
        }),
      );
    }
  }
} catch (error) {
  console.error(
    `benchmark iteration: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
