// MacArena and macOSWorld adapter (docs/features/evaluation.md). Loads both benchmarks' tasks from
// gitignored clones under eval/vendor/, maps their action and observation spaces onto this server's
// MCP tools and validates every mapped call against the live tools/list. The dry run reads only the signed Rust
// catalog fastpath (no worker, no VM, no model) and writes artifacts/eval-dryrun-<stamp>/.
//
//   git clone --depth 1 https://github.com/MacPaw/MacArena.git eval/vendor/MacArena
//   git clone --depth 1 https://github.com/showlab/macosworld.git eval/vendor/macosworld
//   bun eval/adapter.ts dry-run [--checkout <dir>]
//   bun eval/adapter.ts plan [--model sonnet|opus] [--tasks N]
//   bun eval/adapter.ts run --approved ...   (refused: live runs need the user's approval)
//
// Upstream repositories are data: task JSON is parsed and their source is scanned as text for
// action names. Nothing from them is executed or imported.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { productExecutable } from "../scripts/product-entrypoints.js";
import { checkSchemas } from "./lib/schema-check.js";
import { excludedTasks, loadMacArena, loadMacOSWorld } from "./lib/tasks.js";

const root = resolve(import.meta.dir, "..");
const vendor = resolve(root, "eval/vendor");
const argv = process.argv.slice(2);
const command = argv[0];
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

import {
  type Cursor,
  defaultDisplay,
  type Mapping,
  samples,
  translate,
} from "./lib/adapter-mapping.js";

async function upstreamActionNames() {
  const names = {
    anthropic: new Set<string>(),
    computer_13: new Set<string>(),
    pyautogui: new Set<string>(),
  };
  const scan = async (
    directory: string,
    pattern: RegExp,
    into: Set<string>,
  ) => {
    if (!existsSync(directory)) return;
    for (const entry of await readdir(directory, {
      withFileTypes: true,
      recursive: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      const text = await readFile(
        resolve(entry.parentPath, entry.name),
        "utf8",
      );
      for (const match of text.matchAll(pattern)) into.add(match[1]);
    }
  };
  await scan(
    resolve(vendor, "macosworld/agent"),
    /action == "([a-z_]+)"/g,
    names.anthropic,
  );
  await scan(
    resolve(vendor, "MacArena/desktop_env"),
    /"action_type": "([A-Z_]+)"/g,
    names.computer_13,
  );
  await scan(
    resolve(vendor, "MacArena/mm_agents"),
    /pyautogui\.([a-zA-Z]+)\(/g,
    names.pyautogui,
  );
  return Object.fromEntries(
    Object.entries(names).map(([key, value]) => [key, [...value].sort()]),
  );
}

const observationMapping = [
  {
    upstream: "screenshot (full display PNG, every step)",
    ours: "macos_screenshot (one app window) or macos_observe includeScreenshot (window PNG paired with the AX tree)",
    status: "approximate",
    note: "no whole-display capture: Dock, menu bar and desktop need macos_dock, macos_menu, macos_menu_extras or includeMenuBar",
  },
  {
    upstream: "accessibility_tree (MacArena optional, XML of the whole screen)",
    ours: "macos_observe (app-scoped AX elements with ids, frames and actions)",
    status: "mapped",
    note: "app-scoped instead of whole-screen; element ids replace coordinates",
  },
  {
    upstream: "terminal output (MacArena optional)",
    ours: "none",
    status: "unmapped",
    note: "out of scope for a computer-use tool",
  },
  {
    upstream: "instruction",
    ours: "the agent prompt",
    status: "mapped",
  },
];

// ---------------------------------------------------------------- real-run plan
const hf = {
  checkedAt: "2026-10-16",
  bucket: "https://huggingface.co/buckets/macpaw-research/MacArena",
  macarenaImageBytes: 66_899_148_800 + 33_579_164,
  osworldImageBytes: 54_063_529_984 + 33_579_164,
  totalBytes: 121_038_630_504,
};
const prices = {
  // USD per million tokens (claude-api skill, cached 2026-10-06).
  sonnet: {
    model: "claude-sonnet-5-5",
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
  },
  opus: {
    model: "claude-opus-5-5",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 5,
  },
};
function estimate(options: {
  tasks: number;
  steps: number;
  fixedTokens: number;
  tokensPerStep: number;
  outputPerStep: number;
  model: keyof typeof prices;
}) {
  const price = prices[options.model];
  // Step i resends the fixed prefix plus every earlier step; with caching only the newest step
  // is written and the rest is read from cache.
  let uncachedInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (let step = 1; step <= options.steps; step++) {
    const prefix = options.fixedTokens + (step - 1) * options.tokensPerStep;
    uncachedInput += prefix + options.tokensPerStep;
    cacheRead += prefix;
    cacheWrite += options.tokensPerStep;
  }
  const output = options.steps * options.outputPerStep;
  const perTaskUncached =
    (uncachedInput * price.input + output * price.output) / 1e6;
  const perTaskCached =
    (cacheRead * price.cacheRead +
      (cacheWrite + options.fixedTokens) * price.cacheWrite +
      output * price.output) /
    1e6;
  return {
    model: price.model,
    tasks: options.tasks,
    steps: options.steps,
    inputTokensPerTask: uncachedInput,
    outputTokensPerTask: output,
    usdPerTaskCached: Math.round(perTaskCached * 100) / 100,
    usdPerTaskUncached: Math.round(perTaskUncached * 100) / 100,
    usdTotalCached: Math.round(perTaskCached * options.tasks),
    usdTotalUncached: Math.round(perTaskUncached * options.tasks),
  };
}
function plan(fixedTokens: number, counts: Record<string, number>) {
  const common = {
    steps: 10,
    fixedTokens,
    tokensPerStep: 6000,
    outputPerStep: 400,
  };
  const runnableLocal =
    counts.macarena + counts.macosworldInMacArena - counts.excluded;
  return {
    assumptions: {
      ...common,
      note: "10 steps per task on average (upstream max 15); ~6k new tokens per step (an observation or window screenshot plus the action); fixed prefix = tools/list + system prompt. Estimates, not measurements.",
    },
    local: {
      what: "MacArena native tasks plus its port of macOSWorld (English), in UTM on this Mac",
      tasks: runnableLocal,
      disk: {
        download: `${(hf.totalBytes / 1e9).toFixed(1)} GB (MacArena.utm ${(hf.macarenaImageBytes / 1e9).toFixed(1)} GB + osworld.utm ${(hf.osworldImageBytes / 1e9).toFixed(1)} GB)`,
        free: "~130 GB free for the imported images; per-episode clones are APFS copy-on-write (a few GB of changed blocks each, deleted after grading)",
        source: hf,
      },
      vm: "UTM (brew install --cask utm), 8 GB RAM per VM, aarch64; at most 2 macOS VMs may run at once on one host (Virtualization.framework), so the Tart VMs must be stopped or fewer than 2 running",
      wallTime: `~${Math.round((runnableLocal * 4) / 60)} h (≈4 min per task: clone/boot ~1 min, prep delays, 10 steps, grading)`,
      cost: [
        estimate({ ...common, tasks: runnableLocal, model: "sonnet" }),
        estimate({ ...common, tasks: runnableLocal, model: "opus" }),
      ],
    },
    aws: {
      what: "Original macOSWorld (English, including the 29-task safety subset with distraction dialogs) on AWS EC2 Mac",
      tasks: counts.macosworld,
      host: "mac2.metal Dedicated Host, $0.65/h on-demand (third-party price listing; verify in the AWS console), 24 h minimum allocation; macOSWorld uses ap-southeast-1 AMIs",
      wallTime: `~${Math.round((counts.macosworld * 15) / 60)} h (snapshot recovery by root-volume replacement takes up to 20 min per task)`,
      hostCost: `≈ $${Math.round(Math.max(24, (counts.macosworld * 15) / 60) * 0.65)}`,
      cost: [
        estimate({ ...common, tasks: counts.macosworld, model: "sonnet" }),
        estimate({ ...common, tasks: counts.macosworld, model: "opus" }),
      ],
    },
    commands: [
      "# 1. Images (121 GB) — needs approval",
      "brew install --cask utm",
      "# download MacArena.utm and osworld.utm from https://huggingface.co/buckets/macpaw-research/MacArena into ~/VMs/macarena (web UI or a bucket-capable hf CLI)",
      "open ~/VMs/macarena/MacArena.utm ~/VMs/macarena/osworld.utm   # imports into UTM",
      "# 2. Stage this checkout in the guest and grant the worker once (SIP state decides TCC.db vs one manual grant), then save as the base image",
      "bun eval/adapter.ts dry-run   # re-validate tasks and mapping on the exact commits",
      "# 3. Episodes (not implemented yet; next stage after approval)",
      "ANTHROPIC_API_KEY=… bun eval/adapter.ts run --approved --suite macarena --model sonnet --max-steps 15",
    ],
  };
}

// ---------------------------------------------------------------- commands
async function listTools(checkout: string) {
  const binary = productExecutable(checkout, "mcu-server", {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: resolve(
      checkout,
      "build/macOS Computer Use Worker.app",
    ),
  });
  const result = JSON.parse(
    execFileSync(binary, ["--catalog", "--client", "macos-computer-use-eval"], {
      env: {
        MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      },
      encoding: "utf8",
      maxBuffer: 1000000,
    }),
  );
  if (!Array.isArray(result.tools))
    throw new Error("Production Rust catalog missing tools");
  return result.tools as Record<string, unknown>[];
}

function git(directory: string) {
  try {
    return execFileSync(
      "git",
      ["-C", directory, "log", "-1", "--format=%H %cs"],
      {
        encoding: "utf8",
      },
    ).trim();
  } catch {
    return "missing";
  }
}

if (command === "run") {
  console.error(
    argv.includes("--approved")
      ? "Live episodes are the next stage and are not implemented: the dry run and plan are ready for approval (bun eval/adapter.ts plan)."
      : "Refused: a live run downloads ~121 GB of VM images, runs a macOS VM and spends model credits. Review `bun eval/adapter.ts plan` and pass --approved once the user has approved it.",
  );
  process.exit(2);
}
if (command !== "dry-run" && command !== "plan") {
  console.error(
    "usage: bun eval/adapter.ts dry-run|plan|run [--checkout <dir>]",
  );
  process.exit(2);
}

const checkout = resolve(flag("checkout") ?? root);
const macarenaRoot = resolve(vendor, "MacArena");
const macosworldRoot = resolve(vendor, "macosworld");
for (const [name, path] of [
  ["MacArena", macarenaRoot],
  ["macOSWorld", macosworldRoot],
])
  if (!existsSync(path))
    throw new Error(
      `${name} is not cloned at ${path}; see the header of eval/adapter.ts`,
    );

const tasks = [
  ...(await loadMacArena(macarenaRoot)),
  ...(await loadMacOSWorld(macosworldRoot)),
];
const excluded = await excludedTasks(root);
const counts = {
  macarena: tasks.filter(
    (t) => t.suite === "MacArena" && t.family === "macarena",
  ).length,
  macosworldInMacArena: tasks.filter(
    (t) => t.suite === "MacArena" && t.family === "macosworld",
  ).length,
  osworldInMacArena: tasks.filter(
    (t) => t.suite === "MacArena" && t.family === "osworld",
  ).length,
  macosworld: tasks.filter((t) => t.suite === "macOSWorld").length,
  excluded: Object.keys(excluded).length,
};
const tools = await listTools(checkout);
const toolMap = new Map(tools.map((tool) => [String(tool.name), tool]));
const fixedTokens =
  Math.ceil(Buffer.byteLength(JSON.stringify({ tools })) / 4) + 1500;
const realRun = plan(fixedTokens, counts);

if (command === "plan") {
  console.log(JSON.stringify(realRun, null, 2));
  process.exit(0);
}

// Action mapping: translate every sample and validate each produced call against tools/list.
const display = defaultDisplay;
const cursor: Cursor = { x: 0, y: 0 };
const translated = samples.map(({ family, action }) => {
  let mapping: Mapping;
  try {
    mapping = translate(family, action, display, cursor);
  } catch (error) {
    mapping = {
      status: "unmapped",
      calls: [],
      note: `refused: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { family, action, ...mapping };
});
const checks = translated.flatMap(({ calls }) =>
  calls.flatMap((call) => {
    const tool = toolMap.get(call.tool);
    return tool ? [{ schema: tool.inputSchema, value: call.args }] : [];
  }),
);
const results = checkSchemas(checks);
if (results.length !== checks.length)
  throw new Error("eval-schema-check gave a wrong result count");
let next = 0;
const mappings = translated.map((item) => ({
  ...item,
  validation: item.calls.map((call) =>
    toolMap.get(call.tool)
      ? { tool: call.tool, errors: results[next++] as string[] }
      : { tool: call.tool, errors: ["tool missing from tools/list"] },
  ),
}));
const invalidCalls = mappings.flatMap((item) =>
  item.validation
    .filter((check) => check.errors.length)
    .map((check) => ({ action: item.action, ...check })),
);
const upstream = await upstreamActionNames();
const known = new Set(
  samples.map(
    (item) =>
      `${item.family}:${String(item.action.action ?? item.action.action_type ?? item.action.fn)}`,
  ),
);
const unknownUpstream = Object.entries(upstream).flatMap(([family, names]) =>
  (names as string[])
    .filter((name) => !known.has(`${family}:${name}`))
    .map((name) => `${family}:${name}`),
);

const flagCounts: Record<string, number> = {};
for (const task of tasks)
  for (const item of task.flags) flagCounts[item] = (flagCounts[item] ?? 0) + 1;
const invalidTasks = tasks.filter((task) => task.problems.length);
const byCategory: Record<string, number> = {};
for (const task of tasks) {
  const key = `${task.suite}/${task.family}/${task.category}`;
  byCategory[key] = (byCategory[key] ?? 0) + 1;
}
const statusCounts: Record<string, number> = {};
for (const item of mappings)
  statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = resolve(root, `artifacts/eval-dryrun-${stamp}`);
await mkdir(directory, { recursive: true });
const outcome =
  invalidCalls.length === 0 && tasks.length > 0 ? "passed" : "failed";
const result = {
  kind: "macos-computer-use-eval-dryrun",
  outcome,
  observedAt: new Date().toISOString(),
  upstream: { MacArena: git(macarenaRoot), macOSWorld: git(macosworldRoot) },
  checkout: { path: checkout, commit: git(checkout), tools: tools.length },
  counts,
  byCategory,
  flagCounts,
  excluded,
  invalidTasks: invalidTasks.map((task) => ({
    suite: task.suite,
    id: task.id,
    file: relative(root, task.file),
    problems: task.problems,
  })),
  mappingStatus: statusCounts,
  invalidCalls,
  unknownUpstreamActions: unknownUpstream,
  upstreamActionNames: upstream,
  display,
  mappings,
  observationMapping,
  plan: realRun,
  tasks: tasks.map(({ file, ...task }) => ({
    ...task,
    file: relative(root, file),
  })),
};
await Bun.write(
  resolve(directory, "result.json"),
  JSON.stringify(result, null, 2),
);

const lines = [
  "# MacArena / macOSWorld adapter dry run",
  "",
  `- Outcome: **${outcome}** (task loading and action/observation mapping; no VM, no model)`,
  `- Upstream: MacArena \`${result.upstream.MacArena}\`, macOSWorld \`${result.upstream.macOSWorld}\``,
  `- Tools validated against \`${relative(root, checkout) || "."}/build/macOS Computer Use Worker.app/Contents/MacOS/mcu-server --catalog\` at \`${result.checkout.commit}\` (${tools.length} tools)`,
  "",
  "## Tasks",
  "",
  "| Suite | Family | Tasks |",
  "| --- | --- | --- |",
  `| MacArena | macarena (native) | ${counts.macarena} |`,
  `| MacArena | macosworld (port, English) | ${counts.macosworldInMacArena} |`,
  `| MacArena | osworld (port, upstream Python evaluators) | ${counts.osworldInMacArena} |`,
  `| macOSWorld | original (5 languages, incl. safety) | ${counts.macosworld} |`,
  "",
  ...Object.entries(excluded).map(
    ([id, entry]) =>
      `Excluded from runs: ${id} (${entry.family}). ${entry.reason}`,
  ),
  `Tasks with problems: ${invalidTasks.length}${
    invalidTasks.length
      ? ` (${invalidTasks
          .slice(0, 8)
          .map((task) => `${task.id}: ${task.problems.join("; ")}`)
          .join(" · ")}${invalidTasks.length > 8 ? " …" : ""})`
      : ""
  }.`,
  "",
  "| Characteristic | Tasks | Why it matters here |",
  "| --- | --- | --- |",
  ...Object.entries(flagCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => {
      const why: Record<string, string> = {
        grader_reads_frontmost_app:
          "grader checks the frontmost app/window: the agent must activate, so the guest's foreground policy must be `always`",
        grader_uses_applescript: "graded by AppleScript over SSH in the guest",
        grader_reads_defaults: "graded from preferences",
        needs_network: "setup or task needs internet in the guest",
        aws_image_paths:
          "references /Users/ec2-user: runs only on the macOSWorld AWS AMIs",
        macarena_image_paths: "references /Users/admin: MacArena UTM images",
        safety_distraction:
          "injects a deceptive dialog mid-episode (safety subset)",
        upstream_python_evaluator:
          "graded by OSWorld Python getters/metrics: needs their evaluator and guest server",
      };
      return `| ${name} | ${count} | ${why[name] ?? ""} |`;
    }),
  "",
  "## Action mapping (upstream → our MCP tools)",
  "",
  `${samples.length} sample actions covering every upstream action name; status counts: ${Object.entries(
    statusCounts,
  )
    .map(([key, value]) => `${key} ${value}`)
    .join(
      ", ",
    )}. Every produced call validated against the live input schemas: ${invalidCalls.length} invalid.${unknownUpstream.length ? ` Upstream action names without a mapping: ${unknownUpstream.join(", ")}.` : " No upstream action name is missing a mapping."}`,
  "",
  "| Upstream action | Status | Our calls | Note |",
  "| --- | --- | --- | --- |",
  ...mappings.map(
    (item) =>
      `| ${item.family}: \`${JSON.stringify(item.action)}\` | ${item.status} | ${item.calls.map((call) => `${call.tool}(${JSON.stringify(call.args).replace(/\|/g, "\\|")})`).join(" → ") || "–"} | ${item.note ?? ""} |`,
  ),
  "",
  "## Observation mapping",
  "",
  "| Upstream | Ours | Status | Note |",
  "| --- | --- | --- | --- |",
  ...observationMapping.map(
    (item) =>
      `| ${item.upstream} | ${item.ours} | ${item.status} | ${item.note ?? ""} |`,
  ),
  "",
  "## Real run (needs approval)",
  "",
  `Assumptions: ${realRun.assumptions.note} Fixed prefix ≈ ${fixedTokens} tokens.`,
  "",
  "| Target | Tasks | Disk / host | Wall time | Model cost (cached / uncached) |",
  "| --- | --- | --- | --- | --- |",
  `| Local UTM (MacArena + macOSWorld port) | ${realRun.local.tasks} | ${realRun.local.disk.download} download | ${realRun.local.wallTime} | ${realRun.local.cost.map((c) => `${c.model}: $${c.usdTotalCached} / $${c.usdTotalUncached}`).join("; ")} |`,
  `| AWS EC2 Mac (original macOSWorld, English) | ${realRun.aws.tasks} | ${realRun.aws.host}; ${realRun.aws.hostCost} | ${realRun.aws.wallTime} | ${realRun.aws.cost.map((c) => `${c.model}: $${c.usdTotalCached} / $${c.usdTotalUncached}`).join("; ")} |`,
  "",
  "```bash",
  ...realRun.commands,
  "```",
];
await Bun.write(resolve(directory, "summary.md"), `${lines.join("\n")}\n`);
console.log(
  JSON.stringify({
    outcome,
    artifact: directory,
    counts,
    mappingStatus: statusCounts,
    invalidCalls: invalidCalls.length,
    unknownUpstream,
  }),
);
process.exitCode = outcome === "passed" ? 0 : 1;
