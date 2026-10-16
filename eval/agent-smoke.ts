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
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "../e2e/test-worker.js";

const root = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}
const printOnly = argv.includes("--print");
const checkout = resolve(flag("checkout") ?? root);
const server = resolve(checkout, "dist/server.js");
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

// ---------------------------------------------------------------- CLIs
type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
};
type Parsed = {
  model?: string;
  finalText: string;
  toolCalls: string[];
  usage: Usage;
  mcpStatus?: string;
  errors: string[];
};
type Cli = {
  name: string;
  /** Returns undefined when logged in, or why the CLI is skipped. Starts no login flow. */
  auth(): string | undefined;
  /** Writes the temporary config under `dir` and returns the command line. */
  prepare(
    dir: string,
    env: Record<string, string>,
    prompt: string,
  ): Promise<{ args: string[]; env: Record<string, string>; config: string[] }>;
  parse(stdout: string): Parsed;
  /** opencode 2 stays alive after a provider error; end the run when one is reported. */
  fatal?(stdout: string): boolean;
  /** Why a finished run says the CLI cannot be used (for example an ineligible account). */
  unusable?(stdout: string, stderr: string): string | undefined;
};
function quiet(cmd: string, args: string[]): { code: number; out: string } {
  // Some CLIs print their status on stderr; read both.
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000 });
  return {
    code: result.status ?? 1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}
function jsonLines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}
const add = (a?: number, b?: unknown) =>
  typeof b === "number" ? (a ?? 0) + b : a;
// Agents run on the user's Mac: they may not raise apps or launch any (a Chrome launched without
// --use-mock-keychain and --password-store=basic raises keychain prompts on the user's screen).
const blockedTools = [
  "macos_activate_app",
  "macos_start_app",
  // --disable-tools a,b: diagnostic exclusions for one run (recorded in the result).
  ...(flag("disable-tools")?.split(",").filter(Boolean) ?? []),
];

const claude: Cli = {
  name: "claude",
  auth() {
    const status = quiet("claude", ["auth", "status"]);
    return /"loggedIn":\s*true/.test(status.out)
      ? undefined
      : "not logged in (claude auth status)";
  },
  async prepare(dir, env, prompt) {
    const config = resolve(dir, "mcp.json");
    await writeFile(
      config,
      JSON.stringify(
        {
          mcpServers: {
            [serverName]: { command: "node", args: [server], env },
          },
        },
        null,
        2,
      ),
    );
    return {
      config: [config],
      env: {},
      args: [
        "claude",
        "-p",
        prompt,
        "--mcp-config",
        config,
        "--strict-mcp-config",
        "--tools",
        "",
        "--allowedTools",
        `mcp__${serverName}`,
        "--disallowedTools",
        ...blockedTools.map((tool) => `mcp__${serverName}__${tool}`),
        "--setting-sources",
        "project",
        "--no-session-persistence",
        "--max-budget-usd",
        "1",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
    };
  },
  parse(stdout) {
    const parsed: Parsed = {
      finalText: "",
      toolCalls: [],
      usage: {},
      errors: [],
    };
    for (const event of jsonLines(stdout)) {
      if (event.type === "system" && event.subtype === "init") {
        parsed.model = String(event.model ?? "");
        const servers = (event.mcp_servers ?? []) as {
          name: string;
          status: string;
        }[];
        parsed.mcpStatus = servers
          .map((s) => `${s.name}:${s.status}`)
          .join(",");
      }
      if (event.type === "assistant") {
        const content = ((event.message as { content?: unknown[] })?.content ??
          []) as {
          type: string;
          name?: string;
        }[];
        for (const block of content)
          if (block.type === "tool_use" && block.name)
            parsed.toolCalls.push(block.name);
      }
      if (event.type === "result") {
        parsed.finalText = String(event.result ?? "");
        const usage = (event.usage ?? {}) as Record<string, number>;
        parsed.usage = {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cacheReadTokens: usage.cache_read_input_tokens,
          cacheWriteTokens: usage.cache_creation_input_tokens,
          costUsd: event.total_cost_usd as number | undefined,
        };
        if (event.is_error)
          parsed.errors.push(String(event.subtype ?? "error"));
      }
    }
    return parsed;
  },
};

const codex: Cli = {
  name: "codex",
  auth() {
    const status = quiet("codex", ["login", "status"]);
    return status.code === 0 && /logged in/i.test(status.out)
      ? undefined
      : "not logged in (codex login status)";
  },
  async prepare(dir, env, prompt) {
    const toml = (value: unknown) => JSON.stringify(value);
    const envTable = `{${Object.entries(env)
      .map(([key, value]) => `${key}=${toml(value)}`)
      .join(",")}}`;
    const overrides = [
      `mcp_servers.${serverName}.command=${toml("node")}`,
      `mcp_servers.${serverName}.args=${toml([server])}`,
      `mcp_servers.${serverName}.env=${envTable}`,
      `mcp_servers.${serverName}.disabled_tools=${toml(blockedTools)}`,
      `mcp_servers.${serverName}.tool_timeout_sec=120`,
      // Our mutating tools carry destructive annotations, which codex otherwise asks to
      // approve; with approvals off it refuses them. Approve this server's tools only.
      `mcp_servers.${serverName}.default_tools_approval_mode=${toml("approve")}`,
      `approval_policy=${toml("never")}`,
    ];
    // Recorded for repeatability; codex reads these from the flags below, not from this file.
    const record = resolve(dir, "codex-overrides.txt");
    await writeFile(record, `${overrides.join("\n")}\n`);
    return {
      config: [record],
      env: {},
      args: [
        "codex",
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--sandbox",
        "read-only",
        "--cd",
        dir,
        ...overrides.flatMap((item) => ["-c", item]),
        prompt,
      ],
    };
  },
  parse(stdout) {
    const parsed: Parsed = {
      finalText: "",
      toolCalls: [],
      usage: {},
      errors: [],
    };
    for (const event of jsonLines(stdout)) {
      const item = event.item as Record<string, unknown> | undefined;
      if (event.type === "item.completed" && item) {
        if (item.type === "mcp_tool_call")
          parsed.toolCalls.push(`${item.server}.${item.tool}`);
        if (item.type === "agent_message")
          parsed.finalText = String(item.text ?? "");
        if (item.type === "command_execution")
          parsed.toolCalls.push(
            `shell:${String(item.command ?? "").slice(0, 80)}`,
          );
        if (item.type === "error")
          parsed.errors.push(String(item.message ?? "error"));
      }
      if (event.type === "turn.completed") {
        const usage = (event.usage ?? {}) as Record<string, number>;
        parsed.usage.inputTokens = add(
          parsed.usage.inputTokens,
          usage.input_tokens,
        );
        parsed.usage.cacheReadTokens = add(
          parsed.usage.cacheReadTokens,
          usage.cached_input_tokens,
        );
        parsed.usage.outputTokens = add(
          parsed.usage.outputTokens,
          usage.output_tokens,
        );
      }
      if (event.type === "turn.failed" || event.type === "error")
        parsed.errors.push(JSON.stringify(event).slice(0, 300));
    }
    return parsed;
  },
};

const gemini: Cli = {
  name: "gemini",
  auth() {
    if (process.env.GEMINI_API_KEY) return undefined;
    return existsSync(resolve(homedir(), ".gemini/oauth_creds.json"))
      ? undefined
      : "no Gemini credentials (~/.gemini/oauth_creds.json or GEMINI_API_KEY)";
  },
  async prepare(dir, env, prompt) {
    const settings = {
      mcpServers: {
        [serverName]: {
          command: "node",
          args: [server],
          env,
          timeout: 120000,
          trust: true,
          excludeTools: blockedTools,
        },
      },
      tools: {
        exclude: [
          "run_shell_command",
          "write_file",
          "replace",
          "web_fetch",
          "google_web_search",
        ],
      },
    };
    // Project settings in the temporary working directory, plus the same file as system
    // settings so an untrusted-folder policy cannot drop it. Neither is a user config file.
    await mkdir(resolve(dir, ".gemini"), { recursive: true });
    const project = resolve(dir, ".gemini/settings.json");
    const system = resolve(dir, "system-settings.json");
    await writeFile(project, JSON.stringify(settings, null, 2));
    await writeFile(system, JSON.stringify(settings, null, 2));
    return {
      config: [project, system],
      env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: system },
      args: [
        "gemini",
        "-p",
        prompt,
        "--output-format",
        "json",
        "--approval-mode",
        "yolo",
        "--allowed-mcp-server-names",
        serverName,
      ],
    };
  },
  parse(stdout) {
    const parsed: Parsed = {
      finalText: "",
      toolCalls: [],
      usage: {},
      errors: [],
    };
    const start = stdout.indexOf("{");
    let output: Record<string, unknown> = {};
    try {
      output = JSON.parse(stdout.slice(start));
    } catch {
      parsed.errors.push("unparsed JSON output");
    }
    parsed.finalText = String(output.response ?? "");
    const stats = (output.stats ?? {}) as Record<string, unknown>;
    const models = (stats.models ?? {}) as Record<
      string,
      { tokens?: Record<string, number> }
    >;
    parsed.model = Object.keys(models).join(",");
    for (const model of Object.values(models)) {
      const tokens = model.tokens ?? {};
      parsed.usage.inputTokens = add(parsed.usage.inputTokens, tokens.prompt);
      parsed.usage.outputTokens = add(
        parsed.usage.outputTokens,
        tokens.candidates,
      );
      parsed.usage.cacheReadTokens = add(
        parsed.usage.cacheReadTokens,
        tokens.cached,
      );
    }
    const byName = ((stats.tools as Record<string, unknown> | undefined)
      ?.byName ?? {}) as Record<string, { count?: number }>;
    for (const [name, value] of Object.entries(byName))
      for (let i = 0; i < (value.count ?? 1); i++) parsed.toolCalls.push(name);
    if (output.error)
      parsed.errors.push(JSON.stringify(output.error).slice(0, 300));
    return parsed;
  },
  unusable(stdout, stderr) {
    const match = `${stdout}\n${stderr}`.match(
      /IneligibleTierError[^\n]*|Error authenticating[^\n]*/,
    );
    return match
      ? `account cannot use Gemini CLI: ${match[0].slice(0, 200)}`
      : undefined;
  },
};

const opencode: Cli = {
  name: "opencode",
  auth() {
    const list = quiet("opencode", ["auth", "list"]);
    return list.code === 0 && /stored|api|oauth/i.test(list.out)
      ? undefined
      : "no stored opencode credentials (opencode auth list)";
  },
  async prepare(dir, env, prompt) {
    const config = resolve(dir, "opencode.json");
    await writeFile(
      config,
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          mcp: {
            [serverName]: {
              type: "local",
              command: ["node", server],
              environment: env,
              enabled: true,
            },
          },
          tools: {
            bash: false,
            edit: false,
            write: false,
            patch: false,
            webfetch: false,
            ...Object.fromEntries(
              blockedTools.map((tool) => [`${serverName}_${tool}`, false]),
            ),
          },
        },
        null,
        2,
      ),
    );
    return {
      config: [config],
      env: { OPENCODE_CONFIG: config },
      args: [
        "opencode",
        "run",
        "--standalone",
        "--format",
        "json",
        "--auto",
        ...(flag("opencode-model")
          ? ["--model", flag("opencode-model") as string]
          : []),
        prompt,
      ],
    };
  },
  fatal: (stdout) => /^\{"type":"error"/m.test(stdout),
  parse(stdout) {
    const parsed: Parsed = {
      finalText: "",
      toolCalls: [],
      usage: {},
      errors: [],
    };
    const texts: string[] = [];
    for (const event of jsonLines(stdout)) {
      const part = (event.part ?? event) as Record<string, unknown>;
      const type = String(event.type ?? part.type ?? "");
      if (type.includes("tool") && typeof part.tool === "string") {
        parsed.toolCalls.push(part.tool);
        // opencode 2 exposes MCP tools through a code-mode `execute` tool: count the calls to
        // our server inside the code it ran.
        const code = (part.state as { input?: { code?: unknown } } | undefined)
          ?.input?.code;
        if (typeof code === "string")
          for (const match of code.matchAll(
            new RegExp(`tools\\.${serverName}\\.(\\w+)\\(`, "g"),
          ))
            parsed.toolCalls.push(`${serverName}.${match[1]}`);
      }
      if (type === "text" && typeof part.text === "string")
        texts.push(part.text);
      if (
        type.includes("step") &&
        part.tokens &&
        typeof part.tokens === "object"
      ) {
        const tokens = part.tokens as Record<string, unknown>;
        const cache = (tokens.cache ?? {}) as Record<string, number>;
        parsed.usage.inputTokens = add(parsed.usage.inputTokens, tokens.input);
        parsed.usage.outputTokens = add(
          parsed.usage.outputTokens,
          tokens.output,
        );
        parsed.usage.cacheReadTokens = add(
          parsed.usage.cacheReadTokens,
          cache.read,
        );
        parsed.usage.cacheWriteTokens = add(
          parsed.usage.cacheWriteTokens,
          cache.write,
        );
        parsed.usage.costUsd = add(parsed.usage.costUsd, part.cost);
      }
      if (typeof part.modelID === "string") parsed.model = part.modelID;
      if (type === "error")
        parsed.errors.push(JSON.stringify(event).slice(0, 300));
    }
    parsed.finalText = texts.join("\n");
    return parsed;
  },
};
const registry: Record<string, Cli> = { claude, codex, gemini, opencode };

// ---------------------------------------------------------------- run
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
const socketDir = await mkdtemp(resolve(tmpdir(), "as-"));
const socket = resolve(socketDir, "w.sock");
const results: Record<string, unknown>[] = [];
const notes: string[] = [
  `Tools blocked for every CLI: ${blockedTools.join(", ")}.`,
  "Each CLI ran with a temporary MCP config (file in a temporary directory, environment variables and flags); no user MCP config was read for this server or written.",
  "Timings were taken on a shared development Mac while other sessions were building and testing.",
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
        command: "node",
        args: [server],
        stderr: "pipe",
        env: { ...process.env, ...serverEnv } as Record<string, string>,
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
