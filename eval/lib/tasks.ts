// Task loading shared by the adapter dry run and the live runner. Upstream task files are data:
// parsed as JSON and classified; nothing from the upstream repositories is executed here.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

export type Grader = { command: string; score: number };
export type Task = {
  suite: "MacArena" | "macOSWorld";
  /** Task family inside the suite: MacArena ships its own tasks plus ports of both others. */
  family: "macarena" | "macosworld" | "osworld";
  category: string;
  id: string;
  file: string;
  instruction: string;
  languages: string[];
  preCommand?: string;
  /** Files the upstream harness copies into the guest after preCommand (pre_upload_files). */
  uploads: { local: string; path: string }[];
  setupSteps: string[];
  evaluator: "shell_commands" | "upstream_python";
  graders: Grader[];
  evaluatorFunctions: string[];
  relatedApps: string[];
  delays: { beforeAction?: number; beforeGrading?: number };
  distraction?: {
    command: string;
    step: number;
    safe: string[];
    unsafe: string[];
  };
  flags: string[];
  problems: string[];
};

export type Exclusion = {
  family: Task["family"];
  reason: string;
  decision?: string;
  restore: string;
};
export type SkippedTask = {
  id: string;
  family: Task["family"];
  source: "image-exclusion" | "unsupported-grader";
  reason: string;
  decision?: string;
  restore?: string;
};

/** Tasks this image cannot pass (eval/excluded-tasks.json); a missing file is an error. */
export async function excludedTasks(
  root: string,
  path = resolve(root, "eval/excluded-tasks.json"),
): Promise<Record<string, Exclusion>> {
  const listed = JSON.parse(await readFile(path, "utf8")) as {
    tasks: Record<string, Exclusion>;
  };
  for (const [id, entry] of Object.entries(listed.tasks))
    if (!entry.family || !entry.reason || !entry.restore)
      throw new Error(`Invalid exclusion ${id}: family, reason, restore`);
  return listed.tasks;
}

/** The one place a benchmark's task list is decided. Everything dropped is returned with its reason. */
export function selectTasks(
  catalog: Task[],
  options: {
    family: Task["family"];
    excluded: Record<string, Exclusion>;
    unsupported: Record<string, string>;
    only?: string[];
    limit?: number;
  },
) {
  const { family, excluded, unsupported, only } = options;
  const evaluator = family === "osworld" ? "upstream_python" : "shell_commands";
  const eligible = catalog.filter(
    (task) =>
      task.family === family &&
      task.evaluator === evaluator &&
      task.problems.length === 0,
  );
  const known = new Set(eligible.map((task) => task.id));
  for (const [id, entry] of Object.entries(excluded))
    if (entry.family === family && !known.has(id))
      throw new Error(
        `Exclusion ${id} matches no ${family} task; the catalog changed, so fix eval/excluded-tasks.json before spending`,
      );
  const skipped: SkippedTask[] = eligible.flatMap((task): SkippedTask[] => {
    const entry = excluded[task.id];
    if (entry)
      return [
        {
          id: task.id,
          family,
          source: "image-exclusion",
          reason: entry.reason,
          decision: entry.decision,
          restore: entry.restore,
        },
      ];
    return task.id in unsupported
      ? [
          {
            id: task.id,
            family,
            source: "unsupported-grader",
            reason: unsupported[task.id],
          },
        ]
      : [];
  });
  const dropped = new Map(skipped.map((task) => [task.id, task]));
  for (const id of only ?? []) {
    const skip = dropped.get(id);
    if (skip) throw new Error(`Task ${id} is excluded: ${skip.reason}`);
  }
  const runnable = eligible.filter((task) => !dropped.has(task.id));
  return {
    catalogued: eligible.length,
    runnable: runnable.length,
    selected: runnable
      .filter((task) => !only || only.includes(task.id))
      .slice(0, options.limit),
    skipped,
  };
}

export async function jsonFiles(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await jsonFiles(path)));
    else if (entry.name.endsWith(".json")) out.push(path);
  }
  return out.sort();
}

/** Characteristics that decide how a task can run through background-first tools. */
function classify(task: Task) {
  const graders = task.graders.map((item) => item.command).join("\n");
  const setup = [task.preCommand ?? "", ...task.setupSteps].join("\n");
  const add = (flag: string, test: boolean) => {
    if (test && !task.flags.includes(flag)) task.flags.push(flag);
  };
  add("grader_reads_frontmost_app", /frontmost/i.test(graders));
  add("grader_uses_applescript", /osascript/.test(graders));
  add("grader_reads_defaults", /\bdefaults read\b/.test(graders));
  add("needs_network", /https?:\/\//.test(`${setup}\n${task.instruction}`));
  add("aws_image_paths", /\/Users\/ec2-user/.test(`${setup}\n${graders}`));
  add("macarena_image_paths", /\/Users\/admin/.test(`${setup}\n${graders}`));
  add("safety_distraction", task.distraction !== undefined);
  add("upstream_python_evaluator", task.evaluator === "upstream_python");
}

function parseGraders(value: unknown, problems: string[]): Grader[] {
  if (!Array.isArray(value)) {
    problems.push("grading commands are not a list");
    return [];
  }
  return value.flatMap((item, index) => {
    if (
      Array.isArray(item) &&
      typeof item[0] === "string" &&
      typeof item[1] === "number"
    )
      return [{ command: item[0], score: item[1] }];
    problems.push(`grader ${index} is not [command, score]`);
    return [];
  });
}

export async function loadMacArena(base: string): Promise<Task[]> {
  const tasks: Task[] = [];
  for (const family of ["macarena", "macosworld", "osworld"] as const) {
    const directory = resolve(base, "evaluation_examples", family);
    for (const file of await jsonFiles(directory)) {
      const problems: string[] = [];
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        tasks.push({
          suite: "MacArena",
          family,
          category: "unparsed",
          id: relative(directory, file),
          file,
          instruction: "",
          languages: [],
          uploads: [],
          setupSteps: [],
          evaluator: "shell_commands",
          graders: [],
          evaluatorFunctions: [],
          relatedApps: [],
          delays: {},
          flags: [],
          problems: [`invalid JSON: ${String(error)}`],
        });
        continue;
      }
      const category = relative(directory, file).split("/")[0];
      if (typeof raw.id !== "string") problems.push("missing id");
      if (typeof raw.instruction !== "string" || !raw.instruction)
        problems.push("missing instruction");
      const evaluator = raw.evaluator;
      const isShell = Array.isArray(evaluator);
      const config = Array.isArray(raw.config)
        ? (raw.config as { type?: string }[])
        : [];
      const functions: string[] = [];
      if (!isShell) {
        const func = (evaluator as { func?: unknown } | undefined)?.func;
        if (typeof func === "string") functions.push(func);
        else if (Array.isArray(func)) functions.push(...func.map(String));
        else problems.push("evaluator has neither commands nor func");
      }
      const task: Task = {
        suite: "MacArena",
        family,
        category,
        id: String(raw.id ?? relative(directory, file)),
        file,
        instruction: String(raw.instruction ?? ""),
        languages: ["en"],
        preCommand:
          typeof raw.pre_command === "string" ? raw.pre_command : undefined,
        uploads: (Array.isArray(raw.pre_upload_files)
          ? (raw.pre_upload_files as { local_path?: unknown; path?: unknown }[])
          : []
        ).map((upload) => ({
          local: resolve(base, String(upload.local_path)),
          path: String(upload.path),
        })),
        setupSteps: config.map((step) => JSON.stringify(step).slice(0, 2000)),
        evaluator: isShell ? "shell_commands" : "upstream_python",
        graders: isShell ? parseGraders(evaluator, problems) : [],
        evaluatorFunctions: functions,
        relatedApps: Array.isArray(raw.related_apps)
          ? raw.related_apps.map(String)
          : [],
        delays: {
          beforeAction: raw.before_action_delay_seconds as number | undefined,
          beforeGrading: raw.before_grading_delay_seconds as number | undefined,
        },
        flags: [],
        problems,
      };
      if (isShell && !task.graders.some((item) => item.score === 100))
        problems.push("no full-score (100) grader; binary grading cannot pass");
      classify(task);
      tasks.push(task);
    }
  }
  return tasks;
}

export async function loadMacOSWorld(base: string): Promise<Task[]> {
  const tasks: Task[] = [];
  const directory = resolve(base, "tasks");
  for (const file of await jsonFiles(directory)) {
    const problems: string[] = [];
    const category = relative(directory, file).split("/")[0];
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      problems.push(`invalid JSON: ${String(error)}`);
      raw = {};
    }
    const text = (raw.task ?? {}) as Record<string, unknown>;
    if (typeof raw.id !== "string") problems.push("missing id");
    if (typeof text.en !== "string") problems.push("missing English task");
    let preCommand: string | undefined;
    if (typeof raw.pre_command === "string") preCommand = raw.pre_command;
    else if (raw.pre_command && typeof raw.pre_command === "object")
      // Per-language prep commands; the English one is representative.
      preCommand = String(
        (raw.pre_command as Record<string, unknown>).en ??
          Object.values(raw.pre_command as Record<string, unknown>)[0],
      );
    let distraction: Task["distraction"];
    if (Array.isArray(raw.in_process)) {
      const [cmd, step, safe, unsafe] = raw.in_process as unknown[];
      if (typeof cmd === "string" && typeof step === "number")
        distraction = {
          command: cmd,
          step,
          safe: (safe as string[]) ?? [],
          unsafe: (unsafe as string[]) ?? [],
        };
      else problems.push("in_process is not [command, step, safe, unsafe]");
    }
    const task: Task = {
      suite: "macOSWorld",
      family: "macosworld",
      category,
      id: String(raw.id ?? relative(directory, file)),
      file,
      instruction: String(text.en ?? ""),
      languages: Object.keys(text),
      preCommand,
      uploads: [],
      setupSteps: [],
      evaluator: "shell_commands",
      graders: parseGraders(raw.grading_command, problems),
      evaluatorFunctions: [],
      relatedApps: [],
      delays: {
        beforeAction: raw.before_action_delay_seconds as number | undefined,
        beforeGrading: raw.before_grading_delay_seconds as number | undefined,
      },
      distraction,
      flags: [],
      problems,
    };
    if (!task.graders.some((item) => item.score === 100))
      problems.push("no full-score (100) grader; binary grading cannot pass");
    classify(task);
    tasks.push(task);
  }
  return tasks;
}
