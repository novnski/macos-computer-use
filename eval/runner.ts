// Benchmark runner: all families use ONE canonical macOS 27 VM, sequentially.
// Use bun run vm bench 27 --suite <family> --max-usd <cap> --approved.
// See docs/features/reusable-vm.md. UTM base/episode cloning is retired.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildFixture,
  fixtureBundleId,
  type RunningFixture,
  startFixture,
} from "../e2e/native-fixture.js";
import { acquireVmLease } from "../scripts/vm-policy.js";
import type { EpisodeTask, Limits } from "./lib/agent.js";
import { execute } from "./lib/episodes.js";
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
import { offlineEnvironment, offlineNative } from "./lib/offline-native.js";
import { benchmarkBuild } from "./lib/product.js";
import { benchmarkLedgerPath, readLedger } from "./lib/spend.js";
import {
  excludedTasks,
  loadMacArena,
  selectTasks,
  type Task,
} from "./lib/tasks.js";
import { execLocal, LocalProvider, labDefaults } from "./lib/vm.js";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const command = argv[0];
const modelApiKey =
  command === "run" && !argv.includes("--no-agent")
    ? process.env.ANTHROPIC_API_KEY
    : undefined;
const credentials =
  command === "preflight" && Boolean(process.env.ANTHROPIC_API_KEY);
process.env.ANTHROPIC_API_KEY = "";
if (command === "mock" && process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
  throw new Error(
    "Mock evaluation runs only inside a VM; use the session workflow",
  );
if (command === "prepare-base")
  throw new Error(
    "UTM base/episode cloning is retired. Use bun run vm and the canonical version VM; see docs/features/reusable-vm.md",
  );
if (command === "run" && !argv.includes("--lab"))
  throw new Error(
    "A reusable --lab macarena or --lab osworld is required; VM-per-episode runs are forbidden",
  );
if (command === "run" || command === "lab")
  acquireVmLease(`benchmark ${argv.join(" ")}`);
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
  const baseline = flag("baseline-root");
  if (
    argv.includes("--baseline-root") &&
    (!baseline || baseline.startsWith("--"))
  ) {
    throw new Error("--baseline-root requires a preserved runtime directory");
  }
  return benchmarkBuild(root, baseline ? resolve(baseline) : undefined);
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
  const key = labDefaults.keyPath;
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
  const selected = labs[flag("lab") ?? "osworld"];
  if (!selected) throw new Error("Use --lab macarena or --lab osworld");
  const checks = await new LabProvider(root, selected, build).preflight();
  const sdk = existsSync(resolve(root, "eval/node_modules/@anthropic-ai/sdk"));
  checks.push({
    name: "Anthropic SDK",
    ok: sdk,
    detail: sdk
      ? "eval/node_modules/@anthropic-ai/sdk"
      : "run: bun install --cwd eval",
  });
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
} else if (command === "run") {
  if (!argv.includes("--approved")) {
    console.error(
      "Refused: a real run uses the canonical VM and spends model credits. Pass --approved once the user has approved it.",
    );
    process.exit(2);
  }
  const maxUsd = Number(flag("max-usd"));
  if (!Number.isFinite(maxUsd) || maxUsd <= 0)
    throw new Error("--max-usd <dollars> is required");
  if (argv.includes("--out")) {
    const output = flag("out");
    if (!output || output.startsWith("--") || argv.includes("--resume"))
      throw new Error(
        "--out requires a new directory and cannot be combined with --resume",
      );
    if (existsSync(resolve(output)))
      throw new Error("--out already exists; use --resume deliberately");
  }
  // Before any build or VM work: an unknown total stops paid work.
  if (!argv.includes("--no-agent")) await readLedger(benchmarkLedgerPath());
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
  const labName = flag("lab") ?? "";
  const lab = labs[labName];
  if (!lab)
    throw new Error(
      "--lab is macarena or osworld (the same canonical macOS 27 VM)",
    );
  const provider = new LabProvider(root, lab, build);
  const checks = await provider.preflight();
  const blocking = checks.filter(
    (check) => !check.ok && check.name !== "leftover episode clones",
  );
  if (blocking.length) {
    for (const check of blocking)
      console.error(`NO-GO ${check.name}: ${check.detail}`);
    process.exit(1);
  }
  const { selected, skipped } = selectTasks(
    await loadMacArena(resolve(root, "eval/vendor/MacArena")),
    {
      family: offlineNative<Task["family"]>("eval-family", {
        operation: "family",
        suite,
      }),
      excluded: await excludedTasks(root),
      // OSWorld-port tasks the harness runs but that cannot pass on this image (eval/osworld/unsupported.json).
      unsupported: await unsupportedTasks(root),
      only: flag("tasks")?.split(","),
      limit: flag("limit") ? Number(flag("limit")) : undefined,
    },
  );
  if (!selected.length)
    throw new Error(
      `No runnable tasks selected for ${suite}; no benchmark was executed`,
    );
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
    hostBuild: async () => build,
    directory: flag("resume")
      ? resolve(flag("resume") as string)
      : flag("out")
        ? resolve(flag("out") as string)
        : resolve(
            root,
            `artifacts/${noAgent ? "no-agent" : "macarena"}-run-${stamp()}`,
          ),
    title: `MacArena run (${suite}${noAgent ? `, no agent: ${noAgent}` : ""})`,
    provider,
    model: noAgent
      ? new NoAgentModel(noAgent as "DONE" | "FAIL")
      : new AnthropicModel(
          {
            model: modelId,
            effort: (flag("effort") ?? "medium") as "medium",
          },
          modelApiKey ?? "",
        ),
    tasks,
    limits: defaultLimits(),
    maxUsd,
    excluded: skipped,
    aggregateLedger: noAgent ? undefined : benchmarkLedgerPath(),
    stopAfter: flag("stop-after") ? Number(flag("stop-after")) : undefined,
    allowTool: (name) =>
      !(flag("exclude-tools")?.split(",") ?? []).includes(name),
  });
} else if (command === "tasks" || command === "spend") {
  // The driver prints the result; it gets the bridge's environment.
  if (command === "spend") benchmarkLedgerPath();
  process.exitCode =
    spawnSync(
      resolve(root, "scripts/mcu-dev"),
      ["eval-runner", root, ...argv],
      {
        env: offlineEnvironment(command === "spend"),
        stdio: "inherit",
      },
    ).status ?? 1;
} else if (command === "lab") {
  // Family names alias the same disk; deduplicate them for up/down/sync/reset/status.
  const labArguments = argv.slice(1);
  const baselineOption = labArguments.indexOf("--baseline-root");
  if (baselineOption >= 0) labArguments.splice(baselineOption, 2);
  const [action = "status", ...names] = labArguments.filter(
    (arg) => !arg.startsWith("--"),
  );
  const everyday = ["osworld"];
  const fallback =
    action === "status" || action === "down" ? Object.keys(labs) : everyday;
  const chosenAliases = (names.length ? names : fallback).map((name) => {
    const lab = labs[name];
    if (!lab)
      throw new Error(`unknown lab ${name}: ${Object.keys(labs).join(", ")}`);
    return lab;
  });
  const chosen = [
    ...new Map(chosenAliases.map((lab) => [lab.vm, lab])).values(),
  ];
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
    } else if (action === "baseline") {
      await labUp(root, lab);
      const result = await (await import("./lib/lab.js")).labSsh(
        lab,
        `bash /Users/admin/mcu/refresh.sh capture`,
        600000,
      );
      if (result.code !== 0) throw new Error(result.stderr);
      log(result.stdout);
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
  // Guest-only fixture episodes with a scripted model; no model spend.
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
    hostBuild,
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
    "usage: bun eval/runner.ts keygen|preflight|prepare-base|run|tasks|spend|setup-osworld|osworld-support|mock (see the header)",
  );
  process.exitCode = 2;
}
