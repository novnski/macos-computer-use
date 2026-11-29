// Task loading shared by the adapter dry run and the live runner. Upstream task files are data:
// parsed as JSON and classified; nothing from the upstream repositories is executed here.
import { resolve } from "node:path";
import { offlineNative } from "./offline-native.js";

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
  // The driver reads and checks the list; its verbatim text keeps the file's order.
  const { tasksJson } = offlineNative<{ tasksJson: string }>("eval-selection", {
    operation: "exclusions",
    root,
    path,
  });
  return JSON.parse(tasksJson);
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
  // The driver decides; the callers get their own task and exclusion objects back.
  const decided = offlineNative<{
    catalogued: number;
    runnable: number;
    order: {
      selected: number[];
      skipped: { index: number; source: SkippedTask["source"] }[];
    };
  }>("eval-selection", {
    operation: "select",
    catalog: catalog.map(({ id, family, evaluator, problems }) => ({
      id,
      family,
      evaluator,
      problems,
    })),
    options: {
      family,
      excluded: Object.entries(excluded),
      unsupported: Object.entries(unsupported),
      only,
      limit: options.limit === undefined ? undefined : String(options.limit),
    },
  });
  const skipped = decided.order.skipped.map(
    ({ index, source }): SkippedTask => {
      const id = catalog[index].id;
      if (source === "image-exclusion") {
        const entry = excluded[id];
        return {
          id,
          family,
          source,
          reason: entry.reason,
          decision: entry.decision,
          restore: entry.restore,
        };
      }
      return { id, family, source, reason: unsupported[id] };
    },
  );
  return {
    catalogued: decided.catalogued,
    runnable: decided.runnable,
    selected: decided.order.selected.map((index) => catalog[index]),
    skipped,
  };
}

export async function jsonFiles(directory: string): Promise<string[]> {
  return offlineNative<string[]>("eval-catalog", {
    operation: "files",
    base: directory,
  });
}

/** The loaders' object shape: every field the frozen loaders set, in their order. */
function inOrder(task: Task): Task {
  const { delays, distraction } = task;
  return {
    suite: task.suite,
    family: task.family,
    category: task.category,
    id: task.id,
    file: task.file,
    instruction: task.instruction,
    languages: task.languages,
    preCommand: task.preCommand,
    uploads: task.uploads,
    setupSteps: task.setupSteps,
    evaluator: task.evaluator,
    graders: task.graders,
    evaluatorFunctions: task.evaluatorFunctions,
    relatedApps: task.relatedApps,
    delays: {
      beforeAction: delays.beforeAction,
      beforeGrading: delays.beforeGrading,
    },
    ...(distraction && {
      distraction: {
        command: distraction.command,
        step: distraction.step,
        safe: distraction.safe,
        unsafe: distraction.unsafe,
      },
    }),
    flags: task.flags,
    problems: task.problems,
  };
}

export async function loadMacArena(base: string): Promise<Task[]> {
  // JSON text, so nested key order and lone UTF-16 halves arrive as the file had them.
  const text = offlineNative<string>("eval-catalog", {
    operation: "macarena",
    base,
    form: "wire",
  });
  return (JSON.parse(text) as Task[]).map(inOrder);
}

export async function loadMacOSWorld(base: string): Promise<Task[]> {
  // JSON text, so nested key order and lone UTF-16 halves arrive as the file had them.
  const text = offlineNative<string>("eval-catalog", {
    operation: "macosworld",
    base,
    form: "wire",
  });
  return (JSON.parse(text) as Task[]).map(inOrder);
}
