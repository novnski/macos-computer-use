// Live MacArena runner (docs/features/evaluation.md, "Live MacArena runner"). Runs MacArena tasks
// through this checkout's MCP server inside fresh clones of a prepared UTM image, with Claude driving
// our tools, upstream binary grading, resumable progress, cost caps and per-episode artifacts.
//
//   bun eval/runner.ts keygen                       create the runner's SSH key (local only)
//   bun eval/runner.ts preflight                    go/no-go checks for a real run (read-only)
//   bun eval/runner.ts prepare-base --source <vm> --approved-vm [--wait-for-grant]   one-time base image
//   bun eval/runner.ts run --suite macarena --max-usd 25 --approved [--limit N] [--resume <dir>]
//       [--suite macarena|macosworld-port|osworld-port] [--tasks id,...] [--stop-after N] [--max-steps 15]
//       [--max-usd-episode 1] [--effort medium] [--exclude-tools a,b] [--delay-scale 1] [--keep-clones]
//       [--no-agent done|fail]   setup and grading only: every episode ends at once (no model, no spend)
//   run --lab macarena|osworld: every episode in one long-lived lab VM (eval/lib/lab.ts) instead
//       of a UTM clone per episode; bun eval/runner.ts lab up|down|sync|reset|status [lab...] runs them.
//   bun eval/runner.ts setup-osworld               OSWorld port: MacArena clone and graders' venv (once)
//   bun eval/runner.ts osworld-support             which OSWorld-port tasks run (host only, no VM)
//   preflight, prepare-base and run take --vm-dir <folder> (or MCU_EVAL_VM_DIR): sources, bases and
//       episode clones live there as APFS file clones, such as on an external SSD.
//   bun eval/runner.ts mock [--policy click-increment|never-done] [--episodes N] [--max-usd X]
//
// Every command that starts a worker, the fixture or a VM runs through the shared lock:
//   "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun eval/runner.ts ...
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildFixture,
  fixtureBundleId,
  type RunningFixture,
  startFixture,
} from "../e2e/native-fixture.js";
import {
  type Budget,
  type EpisodeResult,
  type EpisodeTask,
  type Limits,
  runEpisode,
} from "./lib/agent.js";
import {
  LabProvider,
  labBuild,
  labDown,
  labReset,
  labRunning,
  labSync,
  labs,
  labUp,
} from "./lib/lab.js";
import {
  AnthropicModel,
  MockModel,
  type MockPolicy,
  type ModelClient,
  NoAgentModel,
  prices,
} from "./lib/models.js";
import {
  harnessPython,
  installHint,
  macarenaCommit,
  macarenaDir,
  runHarness,
  setupOsworld,
  unsupportedTasks,
} from "./lib/osworld.js";
import { loadMacArena, type Task } from "./lib/tasks.js";
import {
  defaultUtm,
  execLocal,
  type Guest,
  LocalProvider,
  osworldBase,
  type Provider,
  UtmProvider,
} from "./lib/vm.js";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const command = argv[0];
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}
const number = (name: string, fallback: number) => {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`--${name} must be a non-negative number`);
  return value;
};

function git(args: string[]): string {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}
async function hostBuild() {
  const { bundleBuildId } = await import("../src/native.js");
  return {
    commit: git(["rev-parse", "HEAD"]),
    // What the guest runs: the server's source tree and the worker build (eval-only commits keep the base).
    serverTree: git(["rev-parse", "HEAD:src"]),
    workerBuildId:
      (await bundleBuildId(
        resolve(root, "build/macOS Computer Use Worker.app"),
      )) ?? "none",
  };
}

// ---------------------------------------------------------------- progress
type Progress = { done: Map<string, EpisodeResult>; spentUsd: number };
async function readProgress(directory: string): Promise<Progress> {
  const text = await readFile(
    resolve(directory, "progress.jsonl"),
    "utf8",
  ).catch(() => "");
  const done = new Map<string, EpisodeResult>();
  let spentUsd = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const result = JSON.parse(line) as EpisodeResult;
    done.set(result.task, result);
    spentUsd += result.costUsd;
  }
  return { done, spentUsd };
}
function summaryMarkdown(
  title: string,
  plan: Record<string, unknown>,
  results: EpisodeResult[],
  stopped?: string,
) {
  const scored = results.filter((item) => item.status !== "infrastructure");
  const passed = scored.filter((item) => item.score > 0).length;
  const cost = results.reduce((sum, item) => sum + item.costUsd, 0);
  const lines = [
    `# ${title}`,
    "",
    `- Model: ${plan.model}; limits: ${JSON.stringify(plan.limits)}; run cap $${plan.maxUsd}.`,
    `- Episodes: ${results.length} of ${(plan.tasks as string[]).length}; scored ${scored.length}; passed ${passed} (${scored.length ? Math.round((passed / scored.length) * 100) : 0} %); spend $${cost.toFixed(4)}${results.some((item) => item.usageEstimated) ? " (estimated: mock usage)" : ""}.`,
    ...(stopped ? [`- Stopped: ${stopped}`] : []),
    ...results
      .filter((item) => item.systemDialogs?.length)
      .map(
        (item) =>
          `- System dialog on screen at the end of ${item.task}: ${item.systemDialogs?.join("; ")}`,
      ),
    "",
    "| Task | Status | Score | Steps | Tool calls (errors) | Input / cache read / cache write / output tokens | Cost USD | Wall s |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (item) =>
        `| ${item.task} | ${item.status}${item.error ? ` (${item.error.slice(0, 80)})` : ""} | ${item.score} | ${item.steps} | ${item.toolCalls} (${item.toolErrors}) | ${item.usage.input} / ${item.usage.cacheRead} / ${item.usage.cacheWrite} / ${item.usage.output} | ${item.costUsd.toFixed(4)} | ${Math.round(item.wallMs / 100) / 10} |`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/** Runs the plan's unfinished episodes in order, one at a time, appending progress after each. */
async function execute(options: {
  directory: string;
  title: string;
  provider: Provider;
  model: ModelClient;
  tasks: (EpisodeTask & {
    prepare?: () => Promise<{
      task: EpisodeTask;
      cleanup: () => Promise<void>;
    }>;
  })[];
  limits: Limits;
  maxUsd: number;
  stopAfter?: number;
  allowTool?: (name: string) => boolean;
}) {
  const { directory, provider, model, limits } = options;
  await mkdir(directory, { recursive: true });
  const planPath = resolve(directory, "plan.json");
  const plan = existsSync(planPath)
    ? JSON.parse(await readFile(planPath, "utf8"))
    : {
        createdAt: new Date().toISOString(),
        provider: provider.name,
        model: model.model,
        client: model.name,
        limits,
        maxUsd: options.maxUsd,
        build: await hostBuild(),
        tasks: options.tasks.map((task) => task.id),
      };
  // Resuming with a wider selection (a pilot, then the suite) extends the recorded plan.
  const added = options.tasks
    .map((task) => task.id)
    .filter((id) => !(plan.tasks as string[]).includes(id));
  if (added.length) plan.tasks = [...plan.tasks, ...added];
  if (!existsSync(planPath) || added.length)
    await writeFile(planPath, JSON.stringify(plan, null, 2));
  const progress = await readProgress(directory);
  const budget: Budget = {
    spentUsd: progress.spentUsd,
    capUsd: options.maxUsd,
  };
  const results: EpisodeResult[] = [...progress.done.values()];
  let stopped: string | undefined;
  let ran = 0;
  for (const planned of options.tasks) {
    if (progress.done.has(planned.id)) continue;
    if (options.stopAfter !== undefined && ran >= options.stopAfter) {
      stopped = `--stop-after ${options.stopAfter}; resume with --resume ${directory}`;
      break;
    }
    if (budget.spentUsd >= budget.capUsd) {
      stopped = `run cost cap $${budget.capUsd} reached`;
      break;
    }
    let result: EpisodeResult | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const prepared = planned.prepare
        ? await planned.prepare()
        : { task: planned, cleanup: async () => {} };
      const episodeDir = resolve(
        directory,
        "episodes",
        planned.id,
        attempt === 1 ? "" : `attempt-${attempt}`,
      );
      let guest: Guest | undefined;
      try {
        guest = await provider.start(`${planned.id.slice(0, 8)}-${attempt}`);
        result = await runEpisode({
          task: prepared.task,
          guest,
          model,
          limits,
          budget,
          directory: episodeDir,
          allowTool: options.allowTool,
        });
      } catch (error) {
        result = {
          task: planned.id,
          status: "infrastructure",
          score: 0,
          steps: 0,
          toolCalls: 0,
          toolErrors: 0,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          usageEstimated: false,
          costUsd: 0,
          wallMs: 0,
          model: model.model,
          error: error instanceof Error ? error.message : String(error),
          finishedAt: new Date().toISOString(),
        };
        await mkdir(episodeDir, { recursive: true });
        await writeFile(
          resolve(episodeDir, "summary.json"),
          JSON.stringify(result, null, 2),
        );
      } finally {
        await guest?.dispose().catch(() => undefined);
        await prepared.cleanup().catch(() => undefined);
      }
      // An environment failure is retried once on a fresh clone; model outcomes never are.
      if (result.status !== "infrastructure") break;
    }
    if (!result) continue;
    ran++;
    results.push(result);
    await appendFile(
      resolve(directory, "progress.jsonl"),
      `${JSON.stringify(result)}\n`,
    );
    console.log(
      `${result.task}: ${result.status} score ${result.score} steps ${result.steps} $${result.costUsd.toFixed(4)} (run $${budget.spentUsd.toFixed(4)})`,
    );
    if (result.status === "run_cost_cap") {
      stopped = `run cost cap $${budget.capUsd} reached during ${result.task}`;
      break;
    }
  }
  await writeFile(
    resolve(directory, "summary.md"),
    summaryMarkdown(options.title, plan, results, stopped),
  );
  console.log(
    JSON.stringify({ artifact: directory, episodes: results.length, stopped }),
  );
  return { results, stopped };
}

const defaultLimits = (): Limits => ({
  maxSteps: number("max-steps", 15),
  maxToolCalls: number("max-tool-calls", 45),
  wallMs: number("episode-minutes", 15) * 60000,
  maxEpisodeUsd: number("max-usd-episode", 1),
  maxTokens: number("max-tokens", 8000),
  delayScale: number("delay-scale", 1),
});
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

// ---------------------------------------------------------------- commands
if (command === "keygen") {
  const key = defaultUtm.keyPath;
  if (existsSync(key)) console.log(`exists: ${key}`);
  else {
    await mkdir(resolve(key, ".."), { recursive: true, mode: 0o700 });
    const result = await execLocal("ssh-keygen", [
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "macos-computer-use-eval",
      "-f",
      key,
    ]);
    if (result.code !== 0) throw new Error(result.stderr);
    console.log(
      `created: ${key} (install it in the base image with ssh-copy-id during prepare-base)`,
    );
  }
} else if (command === "preflight") {
  const build = await hostBuild();
  const utm = new UtmProvider({
    ...defaultUtm,
    vmDir: flag("vm-dir") ?? defaultUtm.vmDir,
    base: flag("base") ?? defaultUtm.base,
    expectedBuild: build,
  });
  const checks = await utm.preflight();
  const sdk = existsSync(resolve(root, "eval/node_modules/@anthropic-ai/sdk"));
  checks.push({
    name: "Anthropic SDK",
    ok: sdk,
    detail: sdk
      ? "eval/node_modules/@anthropic-ai/sdk"
      : "run: bun install --cwd eval",
  });
  // The key is read only from ANTHROPIC_API_KEY when a run starts; preflight only checks presence.
  const credentials = Boolean(process.env.ANTHROPIC_API_KEY);
  checks.push({
    name: "API key",
    ok: credentials,
    detail: credentials
      ? "ANTHROPIC_API_KEY is set"
      : "export ANTHROPIC_API_KEY before a real run",
  });
  const tasks = await loadMacArena(resolve(root, "eval/vendor/MacArena")).catch(
    () => [] as Task[],
  );
  checks.push({
    name: "MacArena tasks",
    ok: tasks.length > 0,
    detail: `${tasks.length} task files in eval/vendor/MacArena`,
  });
  for (const check of checks)
    console.log(
      `${check.ok ? "GO   " : "NO-GO"} ${check.name}: ${check.detail}`,
    );
  console.log(
    checks.every((check) => check.ok)
      ? "\nAll checks pass."
      : "\nNot ready: fix the NO-GO items above.",
  );
  process.exitCode = checks.every((check) => check.ok) ? 0 : 1;
} else if (command === "prepare-base") {
  if (!argv.includes("--approved-vm")) {
    console.error(
      "Refused: prepare-base clones and starts a UTM VM. Pass --approved-vm once the user has approved it.",
    );
    process.exit(2);
  }
  const source = flag("source");
  if (!source)
    throw new Error("--source <imported MacArena UTM VM name> is required");
  // Each image gets its own base: osworld.utm (OSWorld and macOSWorld ports) or MacArena.utm.
  const utm = new UtmProvider({
    ...defaultUtm,
    vmDir: flag("vm-dir") ?? defaultUtm.vmDir,
    base:
      flag("base") ?? (/osworld/i.test(source) ? osworldBase : defaultUtm.base),
  });
  if (!existsSync(`${defaultUtm.keyPath}.pub`))
    throw new Error("No runner SSH key: run `bun eval/runner.ts keygen` first");
  // MacArena's disposable image ships with the password its own provider uses ("admin",
  // desktop_env/providers/utm/provider.py); read from the environment, never from a flag.
  const password = process.env.MACARENA_GUEST_PASSWORD ?? "admin";
  await utm.prepareBase(
    source,
    root,
    await hostBuild(),
    (line) => console.log(line),
    password,
    argv.includes("--wait-for-grant"),
  );
} else if (command === "run") {
  if (!argv.includes("--approved")) {
    console.error(
      "Refused: a real run starts UTM VMs and spends model credits. Pass --approved once the user has approved it.",
    );
    process.exit(2);
  }
  const maxUsd = Number(flag("max-usd"));
  if (!Number.isFinite(maxUsd) || maxUsd <= 0)
    throw new Error("--max-usd <dollars> is required");
  const modelId = flag("model") ?? "claude-sonnet-5-5";
  if (!prices[modelId]) throw new Error(`unknown model ${modelId}`);
  const build = await hostBuild();
  const suite = flag("suite") ?? "macarena";
  if (!["macarena", "macosworld-port", "osworld-port"].includes(suite))
    throw new Error(
      "--suite is macarena, macosworld-port or osworld-port (one run per image)",
    );
  if (suite === "osworld-port") {
    if (!existsSync(harnessPython(root)))
      throw new Error(`no OSWorld-port Python environment: run ${installHint}`);
    // The support list and the docs were checked against one MacArena commit.
    const head = git(["-C", macarenaDir(root), "rev-parse", "HEAD"]);
    if (head !== macarenaCommit)
      throw new Error(
        `eval/vendor/MacArena is at ${head}, not ${macarenaCommit}: run ${installHint}`,
      );
  }
  // --lab <name>: every episode in one long-lived lab VM (eval/lib/lab.ts); otherwise a fresh UTM
  // clone per episode.
  const labName = flag("lab");
  const lab = labName ? labs[labName] : undefined;
  if (labName && !lab)
    throw new Error(`--lab is ${Object.keys(labs).join(" or ")}`);
  const utm = lab
    ? undefined
    : new UtmProvider({
        ...defaultUtm,
        vmDir: flag("vm-dir") ?? defaultUtm.vmDir,
        base:
          flag("base") ??
          (suite === "macarena" ? defaultUtm.base : osworldBase),
        expectedBuild: build,
      });
  const provider = lab
    ? new LabProvider(root, lab, build)
    : (utm as UtmProvider);
  const checks = await provider.preflight();
  const blocking = checks.filter(
    (check) => !check.ok && check.name !== "leftover episode clones",
  );
  if (blocking.length) {
    for (const check of blocking)
      console.error(`NO-GO ${check.name}: ${check.detail}`);
    process.exit(1);
  }
  // --keep-clones: another runner works next to this one (two macOS guests at once), so the other
  // runner's episode clone is not a leftover.
  const removed =
    !utm || argv.includes("--keep-clones") ? [] : await utm.removeLeftovers();
  if (removed.length)
    console.log(`removed leftover clones: ${removed.join(", ")}`);
  const family =
    suite === "osworld-port"
      ? "osworld"
      : suite === "macosworld-port"
        ? "macosworld"
        : "macarena";
  const only = flag("tasks")?.split(",");
  // OSWorld-port tasks the harness runs but that cannot pass on this image (eval/osworld/unsupported.json).
  const unsupported = await unsupportedTasks(root);
  const all = (
    await loadMacArena(resolve(root, "eval/vendor/MacArena"))
  ).filter(
    (task) =>
      task.family === family &&
      task.evaluator ===
        (family === "osworld" ? "upstream_python" : "shell_commands") &&
      task.problems.length === 0 &&
      !(task.id in unsupported),
  );
  const selected = all
    .filter((task) => !only || only.includes(task.id))
    .slice(0, flag("limit") ? Number(flag("limit")) : undefined);
  // MacArena's UTM provider starts vm_files/allow_permission.py in the guest before every task to
  // click Allow/OK on permission dialogs that task setup, graders and apps raise. That script walks
  // every process's windows through System Events and timed out (5 s) whenever several apps were
  // open, so a dialog stayed up. eval/lib/guest-allow.js does the same job: it reads the window list
  // every 0.5 s and asks System Events only about the processes that present permission prompts,
  // with the same button names. It runs only inside the disposable guest.
  const allowScript = await readFile(
    resolve(root, "eval/lib/guest-allow.js"),
    "utf8",
  );
  const environment = [
    "pkill -f mcu-allow.js >/dev/null 2>&1; pkill -f allow_permission.py >/dev/null 2>&1",
    `cat > /tmp/mcu-allow.js <<'MCU_ALLOW'\n${allowScript}\nMCU_ALLOW`,
    "nohup /usr/bin/osascript -l JavaScript /tmp/mcu-allow.js > /tmp/mcu-allow.log 2>&1 &",
    // Apps already running before the task's own setup (a clean base starts none but Finder).
    "ps -axo command= | sed -n 's|^/\\(System/\\)\\{0,1\\}Applications/\\([^/]*\\)\\.app/Contents/MacOS/.*|\\2|p'",
    "true",
  ].join("\n");
  const tasks: EpisodeTask[] = selected.map((task) =>
    task.evaluator === "upstream_python"
      ? {
          id: task.id,
          instruction: task.instruction,
          // Upstream's install.sh turns Spotlight indexing on before every task.
          environment: `sudo -n mdutil -a -i on >/dev/null 2>&1\n${environment}`,
          graders: [],
          // Upstream waits 10 s after setup before the first observation (runners/lib_run_single.py).
          delays: { beforeAction: 10 },
          upstreamSetup: async (guest, directory) => {
            const result = await runHarness({
              root,
              phase: "setup",
              directory,
              taskFile: task.file,
              guest,
            });
            return { ok: result.ok, error: result.error, summary: result };
          },
          upstreamGrade: async (guest, directory, agentFailed) => {
            const result = await runHarness({
              root,
              phase: "evaluate",
              directory,
              taskFile: task.file,
              guest,
              agentFailed,
            });
            return {
              score: result.ok ? (result.score ?? 0) : 0,
              error: result.ok ? undefined : result.error,
              details: result,
            };
          },
        }
      : {
          id: task.id,
          instruction: task.instruction,
          environment,
          preCommand: task.preCommand,
          uploads: task.uploads,
          graders: task.graders,
          delays: task.delays,
        },
  );
  const noAgent = argv.includes("--no-agent")
    ? (flag("no-agent") ?? "done").toUpperCase()
    : undefined;
  if (noAgent && noAgent !== "DONE" && noAgent !== "FAIL")
    throw new Error("--no-agent takes done or fail");
  await execute({
    directory: flag("resume")
      ? resolve(flag("resume") as string)
      : resolve(
          root,
          `artifacts/${noAgent ? "no-agent" : "macarena"}-run-${stamp()}`,
        ),
    title: `MacArena run (${suite}${noAgent ? `, no agent: ${noAgent}` : ""})`,
    provider,
    model: noAgent
      ? new NoAgentModel(noAgent as "DONE" | "FAIL")
      : new AnthropicModel({
          model: modelId,
          effort: (flag("effort") ?? "medium") as "medium",
        }),
    tasks,
    limits: defaultLimits(),
    maxUsd,
    stopAfter: flag("stop-after") ? Number(flag("stop-after")) : undefined,
    allowTool: (name) =>
      !(flag("exclude-tools")?.split(",") ?? []).includes(name),
  });
} else if (command === "lab") {
  // bun eval/runner.ts lab up|down|sync|reset|status [macarena|osworld|osworld2 ...]
  const [action = "status", ...names] = argv
    .slice(1)
    .filter((arg) => !arg.startsWith("--"));
  // Without names, up, sync and reset take the two everyday labs: osworld2 (full rounds only) would
  // be a third macOS guest, and Apple allows two.
  const everyday = ["macarena", "osworld"];
  const fallback =
    action === "status" || action === "down" ? Object.keys(labs) : everyday;
  const chosen = (names.length ? names : fallback).map((name) => {
    const lab = labs[name];
    if (!lab)
      throw new Error(`unknown lab ${name}: ${Object.keys(labs).join(", ")}`);
    return lab;
  });
  const log = (line: string) => console.log(line);
  for (const lab of chosen) {
    if (action === "up") {
      await labUp(root, lab);
      log(
        `${lab.name}: ${lab.vm} up (SSH 127.0.0.1:${lab.sshPort}, Chrome 127.0.0.1:${lab.chromiumPort})`,
      );
    } else if (action === "down") {
      await labDown(lab);
      log(`${lab.name}: ${lab.vm} stopped`);
    } else if (action === "sync") {
      await labUp(root, lab);
      await labSync(root, lab, await hostBuild(), log);
    } else if (action === "reset") {
      await labReset(root, lab, await hostBuild(), log);
    } else if (action === "status") {
      const running = labRunning(lab);
      const held = running ? await labBuild(lab) : {};
      log(
        `${lab.name}: ${lab.vm} ${running ? `running, build ${held.commit ?? "none"}` : "stopped"}`,
      );
    } else throw new Error("lab takes up, down, sync, reset or status");
  }
} else if (command === "setup-osworld") {
  await setupOsworld(root, (line) => console.log(line));
  const checked = await runHarness({
    root,
    phase: "check",
    directory: resolve(root, `artifacts/osworld-setup-${stamp()}`),
  });
  if (!checked.tasks)
    throw new Error(`upstream's code does not load: ${checked.error}`);
  console.log(
    `ready: upstream's code loads; ${checked.tasks.filter((task) => !task.reasons.length).length} of ${checked.tasks.length} tasks resolve (bun eval/runner.ts osworld-support for the list)`,
  );
} else if (command === "osworld-support") {
  // Which OSWorld-port tasks the runner can run: upstream's own code must resolve every setup
  // step, getter and metric (checked by importing it, host only), and the task must not be listed
  // in eval/osworld/unsupported.json (found by no-agent setup and grading checks in a guest).
  const directory = resolve(root, `artifacts/osworld-support-${stamp()}`);
  await mkdir(directory, { recursive: true });
  const checked = await runHarness({ root, phase: "check", directory });
  if (!checked.tasks) throw new Error(`support check failed: ${checked.error}`);
  const unsupported = await unsupportedTasks(root);
  const rows = checked.tasks.map((task) => ({
    ...task,
    reasons: [
      ...task.reasons,
      ...(unsupported[task.id] ? [unsupported[task.id]] : []),
    ],
  }));
  const runnable = rows.filter((row) => !row.reasons.length);
  const lines = [
    "# OSWorld-port support",
    "",
    `Runnable: ${runnable.length} of ${rows.length}.`,
    "",
    "| Task | Reason |",
    "| --- | --- |",
    ...rows
      .filter((row) => row.reasons.length)
      .map((row) => `| ${row.file} | ${row.reasons.join("; ")} |`),
  ];
  await writeFile(
    resolve(directory, "support.json"),
    JSON.stringify(
      { runnable: runnable.length, total: rows.length, tasks: rows },
      null,
      2,
    ),
  );
  await writeFile(resolve(directory, "support.md"), `${lines.join("\n")}\n`);
  console.log(
    JSON.stringify({
      artifact: directory,
      runnable: runnable.length,
      total: rows.length,
    }),
  );
} else if (command === "mock") {
  // Local fixture episodes with a scripted model: exercises the loop, grading, caps, progress and
  // artifacts without a VM, a download or model spend.
  const { stageTestWorker } = await import("../e2e/test-worker.js");
  const appPath = await stageTestWorker(root);
  const fixtureApp = await buildFixture(root);
  const policy = (flag("policy") ?? "click-increment") as MockPolicy;
  const episodes = number("episodes", 1);
  const directory = flag("resume")
    ? resolve(flag("resume") as string)
    : resolve(root, `artifacts/runner-mock-${stamp()}`);
  const tasks = Array.from({ length: episodes }, (_, index) => {
    const id = `fixture-click-3-${policy}-${index + 1}`;
    let fixture: RunningFixture | undefined;
    const base: EpisodeTask = {
      id,
      instruction: `In the macOS app "macOS Computer Use Fixture" (${fixtureBundleId}), click its Increment button exactly 3 times.`,
      graders: [],
      delays: {},
    };
    return {
      ...base,
      prepare: async () => {
        const stateDir = resolve(directory, "episodes", id, "fixture");
        fixture = await startFixture(fixtureApp, stateDir);
        const pid = fixture.pid;
        return {
          task: {
            ...base,
            instruction: `${base.instruction} Its process ID is ${pid}.`,
            // Our own fixture grader (local only): the fixture's state file shows 3 clicks.
            graders: [
              {
                command: `grep -q '"clicks":3,' ${JSON.stringify(fixture.statePath)} && echo True || echo False`,
                score: 100,
              },
            ],
            setup: async () => {
              const ready = await fixture?.until(
                (state) => typeof state.pid === "number",
                10000,
              );
              if (!ready) throw new Error("fixture did not start");
            },
          },
          cleanup: async () => {
            fixture?.app.kill();
            if (fixture) await fixture.app.exited;
          },
        };
      },
    };
  });
  // The mock model targets the current episode's fixture by bundle ID (one fixture at a time).
  const model = new MockModel(policy, fixtureBundleId);
  const limits = {
    ...defaultLimits(),
    maxSteps: number("max-steps", policy === "never-done" ? 5 : 15),
    delayScale: 0,
  };
  const outcome = await execute({
    directory,
    title: `Runner mock episodes (${policy})`,
    provider: new LocalProvider(root, appPath),
    model,
    tasks,
    limits,
    maxUsd: number("max-usd", 0.5),
    stopAfter: flag("stop-after") ? Number(flag("stop-after")) : undefined,
  });
  process.exitCode = outcome.results.every(
    (item) => item.status !== "infrastructure",
  )
    ? 0
    : 1;
} else {
  console.error(
    "usage: bun eval/runner.ts keygen|preflight|prepare-base|run|setup-osworld|osworld-support|mock (see the header)",
  );
  process.exitCode = 2;
}
