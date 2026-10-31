// Real-agent smoke suite (docs/features/evaluation.md): runs the installed agent CLIs headless
// against this checkout's MCP server on the native fixture and scores each run by fixture state.
// Each CLI gets a temporary MCP config (a file in a temporary directory, environment variables and
// flags); no `mcp add` command runs and no user config file is written.
//
//   lock="$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh"
//   "$lock" bun eval/agent-smoke.ts                  # one task per authenticated CLI
//   "$lock" bun eval/agent-smoke.ts --cli claude --task click-increment
//   bun eval/agent-smoke.ts --print                  # show configs and commands, run nothing
//
// Flags: --cli <name,...>, --task <id>, --all-tasks, --checkout <dir>, --timeout <s>, --print.
// Without --task, an Accessibility-dependent task runs when the worker has the grant and the
// permission-free fixture-pid task otherwise. Writes artifacts/agent-smoke-<stamp>/.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assertUserFocusKept, frontmostApp } from "../e2e/focus-guard.js";
import {
  buildFixture,
  type FixtureState,
  type RunningFixture,
  startFixture,
} from "../e2e/native-fixture.js";
import { socketPath } from "../e2e/socket-dir.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "../e2e/test-worker.js";
import {
  productExecutable,
  productLaunch,
} from "../scripts/product-entrypoints.js";
import type { Usage } from "./lib/smoke-types.js";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}
const printOnly = argv.includes("--print");
const checkout = resolve(flag("checkout") ?? root);
const server = productExecutable(checkout, "mcu", {
  ...process.env,
  MACOS_COMPUTER_USE_APP_PATH: resolve(
    checkout,
    "build/macOS Computer Use Worker.app",
  ),
});
const timeoutMs = Number(flag("timeout") ?? 300) * 1000;
const clis = (flag("cli") ?? "claude,codex,gemini,opencode")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const serverName = "mcu";
const fixtureName = "macOS Computer Use Fixture";

// ---------------------------------------------------------------- tasks
type Task = {
  id: string;
  needs: "none" | "accessibility";
  prompt: (pid: number) => string;
  score: (
    before: FixtureState,
    after: FixtureState,
    finalText: string,
    pid: number,
  ) => boolean;
  expectation: string;
};
const rules =
  "Use only the macos-computer-use MCP tools (no shell commands, files or web). Work in the background: never activate apps or bring them to the front, and never launch apps or browsers. Keep it short.";
const tasks: Task[] = [
  {
    id: "click-increment",
    needs: "accessibility",
    prompt: (pid) =>
      `In the running macOS app "${fixtureName}" (process ID ${pid}), click its Increment button exactly 3 times, observing the app again before each click. ${rules} Reply "done" when finished.`,
    score: (before, after) =>
      Number(after.clicks) === Number(before.clicks ?? 0) + 3,
    expectation: "fixture click count +3",
  },
  {
    id: "set-text",
    needs: "accessibility",
    prompt: (pid) =>
      `In the running macOS app "${fixtureName}" (process ID ${pid}), replace the whole content of its editable text field with exactly: agent smoke ok. ${rules} Reply "done" when finished.`,
    score: (_before, after) => after.text === "agent smoke ok",
    expectation: 'fixture text field equals "agent smoke ok"',
  },
  {
    id: "fixture-pid",
    needs: "none",
    prompt: () =>
      `Find the running macOS app named "${fixtureName}" and reply with only its process ID as a number. ${rules}`,
    score: (_before, _after, finalText, pid) =>
      new RegExp(`\\b${pid}\\b`).test(finalText),
    expectation:
      "answer contains the fixture's process ID (needs no permission)",
  },
];

import { smokeClients } from "./lib/smoke-clients.js";

// Agents run on the user's Mac: they may not raise apps or launch any (a Chrome launched without
// --use-mock-keychain and --password-store=basic raises keychain prompts on the user's screen).
const blockedTools = [
  "macos_activate_app",
  "macos_start_app",
  // --disable-tools a,b: diagnostic exclusions for one run (recorded in the result).
  ...(flag("disable-tools")?.split(",").filter(Boolean) ?? []),
];

const registry = smokeClients(checkout, serverName, blockedTools, flag);

function run(
  args: string[],
  env: Record<string, string>,
  cwd: string,
  /** Ends the run early when the CLI reports a fatal error but keeps running. */
  fatal?: (stdout: string) => boolean,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (fatal?.(stdout)) {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        stdout,
        stderr,
        ms: Date.now() - started,
        timedOut,
      });
    });
  });
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = resolve(root, `artifacts/agent-smoke-${stamp}`);
await mkdir(directory, { recursive: true });
const socket = socketPath();
const results: Record<string, unknown>[] = [];
const notes: string[] = [
  `Tools blocked for every CLI: ${blockedTools.join(", ")}.`,
  "Each CLI ran with a temporary MCP config (file in a temporary directory, environment variables and flags); no user MCP config was read for this server or written.",
  "Native fixture operations and timings run only inside the verification VM.",
  "External CLI billing belongs to this separate diagnostic; the release benchmark budget is enforced only by workflow-benchmark.",
];
let fixture: RunningFixture | undefined;
let accessibility = false;
let outcome = "failed";
let failure: string | undefined;
const { queryWorker } = await import("../src/native.js");
try {
  const appPath = printOnly
    ? resolve(checkout, "build/macOS Computer Use Worker.app")
    : await stageTestWorker(checkout);
  const serverEnv = {
    MACOS_COMPUTER_USE_APP_PATH: appPath,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_E2E_VM: process.env.MACOS_COMPUTER_USE_E2E_VM ?? "",
    MACOS_COMPUTER_USE_E2E_TEST_GRANTS: "1",
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "core",
  };
  let pid = 0;
  if (!printOnly) {
    // Preflight through our own client: worker permissions decide which task can be scored.
    const client = new Client({
      name: "agent-smoke-preflight",
      version: "0.1.0",
    });
    await client.connect(
      new StdioClientTransport({
        ...productLaunch(checkout, "mcp", {
          ...serverEnv,
          MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
        }),
        stderr: "pipe",
      }),
    );
    const permissions = (
      (await client.callTool({ name: "macos_permissions", arguments: {} }))
        .structuredContent as { data?: Record<string, unknown> }
    )?.data;
    accessibility = permissions?.accessibility === true;
    await client.close();
    fixture = await startFixture(await buildFixture(root), directory);
    pid = fixture.pid;
    if (!accessibility)
      notes.push(
        "The worker has no Accessibility grant on this Mac, so tasks that read or act on the fixture are blocked; only fixture-pid can be scored.",
      );
  }
  const forced = flag("task");
  for (const name of clis) {
    const cli = registry[name];
    if (!cli) {
      results.push({ cli: name, status: "skipped", reason: "unknown CLI" });
      continue;
    }
    const why = cli.auth();
    if (why) {
      results.push({ cli: name, status: "skipped", reason: why });
      continue;
    }
    const chosen = forced
      ? tasks.filter((task) => task.id === forced)
      : argv.includes("--all-tasks")
        ? tasks
        : [
            tasks.find(
              (task) => task.needs === "none" || accessibility,
            ) as Task,
          ];
    for (const task of chosen) {
      if (task.needs === "accessibility" && !accessibility && !printOnly) {
        results.push({
          cli: name,
          task: task.id,
          status: "blocked",
          reason: "worker lacks Accessibility permission",
        });
        continue;
      }
      const dir = await mkdtemp(resolve(tmpdir(), `as-${name}-`));
      const prompt = task.prompt(pid || 12345);
      const prepared = await cli.prepare(dir, serverEnv, prompt);
      const record = {
        cli: name,
        task: task.id,
        expectation: task.expectation,
        command: prepared.args.map((arg) =>
          arg === prompt ? "<prompt>" : arg,
        ),
        env: prepared.env,
        prompt,
        config: Object.fromEntries(
          await Promise.all(
            prepared.config.map(async (path) => [
              path,
              await Bun.file(path).text(),
            ]),
          ),
        ),
      };
      if (printOnly) {
        results.push({ ...record, status: "printed" });
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      const front = frontmostApp();
      const before = (await fixture?.state()) ?? {};
      console.log(`${name}/${task.id}: running`);
      const output = await run(prepared.args, prepared.env, dir, cli.fatal);
      await Bun.write(
        resolve(directory, `${name}-${task.id}.stdout.jsonl`),
        output.stdout,
      );
      await Bun.write(
        resolve(directory, `${name}-${task.id}.stderr.txt`),
        output.stderr,
      );
      const parsed = cli.parse(output.stdout);
      const unusable = cli.unusable?.(output.stdout, output.stderr);
      if (unusable) {
        results.push({
          ...record,
          status: "skipped",
          reason: unusable,
          wallMs: output.ms,
        });
        console.log(`${name}/${task.id}: skipped (${unusable})`);
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      // Effects can land just after the agent reports; give the fixture a moment.
      const after =
        (await fixture?.until(
          (s) => task.score(before, s, parsed.finalText, pid),
          3000,
        )) ??
        (await fixture?.state()) ??
        {};
      const ourCalls = parsed.toolCalls.filter((call) =>
        /macos_|^js(_reset)?$/.test(call),
      );
      const scored = task.score(before, after, parsed.finalText, pid);
      const passed = scored && ourCalls.length > 0;
      let focus: unknown;
      try {
        focus = assertUserFocusKept(front, `${name} ${task.id}`);
      } catch (error) {
        focus = { error: String(error) };
      }
      results.push({
        ...record,
        status: passed ? "passed" : "failed",
        reason: passed
          ? undefined
          : output.timedOut
            ? `timed out after ${timeoutMs / 1000} s`
            : parsed.errors.length
              ? `CLI error: ${parsed.errors[0].slice(0, 160)}`
              : !ourCalls.length
                ? "no call to the macos-computer-use server"
                : "fixture state did not match",
        exitCode: output.code,
        wallMs: output.ms,
        model: parsed.model,
        mcpStatus: parsed.mcpStatus,
        toolCalls: parsed.toolCalls,
        usage: parsed.usage,
        finalText: parsed.finalText.slice(0, 500),
        errors: parsed.errors,
        fixture: {
          before: { clicks: before.clicks, text: before.text },
          after: { clicks: after.clicks, text: after.text },
        },
        focus,
      });
      console.log(
        `${name}/${task.id}: ${passed ? "passed" : "failed"} in ${Math.round(output.ms / 1000)} s`,
      );
      await rm(dir, { recursive: true, force: true });
    }
  }
  const ran = results.filter(
    (item) => item.status === "passed" || item.status === "failed",
  );
  outcome = printOnly
    ? "printed"
    : ran.length === 0
      ? "blocked"
      : ran.every((item) => item.status === "passed")
        ? "passed"
        : "failed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
} finally {
  fixture?.app.kill();
  if (fixture) await fixture.app.exited;
  if (!printOnly) {
    await waitForConsentSettled(() => queryWorker("permissions", socket));
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
    await removeStoppedSocket(socket, () => queryWorker("permissions", socket));
  }
  const summary = [
    "# Agent smoke",
    "",
    `- Outcome: **${outcome}**${failure ? ` (${failure.split("\n")[0]})` : ""}; server \`${server}\`; worker Accessibility: ${accessibility}.`,
    ...notes.map((note) => `- ${note}`),
    "",
    "| CLI | Task | Status | Wall s | Model | MCP calls | Input tok | Cached tok | Output tok | Cost USD | Note |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map((item) => {
      const usage = (item.usage ?? {}) as Usage;
      const calls = ((item.toolCalls as string[] | undefined) ?? []).filter(
        (call) => /macos_|^js/.test(call),
      );
      return `| ${item.cli} | ${item.task ?? "–"} | ${item.status} | ${item.wallMs ? Math.round(Number(item.wallMs) / 100) / 10 : "–"} | ${item.model ?? "–"} | ${calls.length ? calls.join(", ") : "–"} | ${usage.inputTokens ?? "–"} | ${usage.cacheReadTokens ?? "–"} | ${usage.outputTokens ?? "–"} | ${usage.costUsd !== undefined ? usage.costUsd.toFixed(4) : "–"} | ${item.reason ?? ""} |`;
    }),
  ];
  await Bun.write(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        kind: "macos-computer-use-agent-smoke",
        outcome,
        failure,
        observedAt: new Date().toISOString(),
        checkout,
        accessibility,
        notes,
        results,
      },
      null,
      2,
    ),
  );
  await Bun.write(resolve(directory, "summary.md"), `${summary.join("\n")}\n`);
  console.log(JSON.stringify({ outcome, artifact: directory }));
  process.exitCode =
    outcome === "passed" || outcome === "printed"
      ? 0
      : outcome === "blocked"
        ? 2
        : 1;
}
