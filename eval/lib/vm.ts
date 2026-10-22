// Shared benchmark execution, staging and readiness. LabProvider owns the one version VM.
// Mock fixtures are guest-only; the UTM cloning implementation has been removed.
import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Exec = { code: number; stdout: string; stderr: string; ms: number };
export type Check = { name: string; ok: boolean; detail: string };
export type McpCommand = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};
/**
 * The same server with every tool published. The default profile (core) hides
 * macos_permissions, which only the runner's own readiness checks call; the model keeps the
 * default profile users get.
 */
export function withFullProfile(mcp: McpCommand): McpCommand {
  const setting = "MACOS_COMPUTER_USE_TOOL_PROFILE";
  if (mcp.command === "ssh") {
    const args = [...mcp.args];
    const last = args.length - 1;
    if (!args[last]?.startsWith("env "))
      throw new Error("guest MCP command does not start with env");
    args[last] = `env ${setting}=full ${args[last].slice(4)}`;
    return { ...mcp, args };
  }
  return { ...mcp, env: { ...mcp.env, [setting]: "full" } };
}
export interface Guest {
  id: string;
  /** Runs a shell command in the task environment; `input` is its stdin. */
  exec(command: string, timeoutMs?: number, input?: string): Promise<Exec>;
  /** Starts this checkout's MCP server inside the environment, speaking stdio. */
  mcp: McpCommand;
  /** The guest's address as the host reaches it (UTM); the OSWorld port's Chrome steps use it. */
  address?: string;
  /** The host port that reaches the guest's Chrome debugging port 9222 (9222 when unset). */
  chromiumPort?: number;
  dispose(): Promise<void>;
}
export interface Provider {
  name: "local" | "lab";
  preflight(): Promise<Check[]>;
  start(episode: string): Promise<Guest>;
}

/** Runs a local command with a deadline; never throws for a non-zero exit. */
export function execLocal(
  command: string,
  args: string[],
  options: {
    timeoutMs?: number;
    env?: Record<string, string>;
    cwd?: string;
    input?: string;
  } = {},
): Promise<Exec> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      options.timeoutMs ?? 60000,
    );
    child.on("error", (error) => {
      stderr += String(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? (signal ? 128 : 1),
        stdout,
        stderr:
          signal === "SIGKILL" ? `${stderr}\n[killed after timeout]` : stderr,
        ms: Date.now() - started,
      });
    });
  });
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const runnerState = resolve(
  homedir(),
  "Library/Application Support/macos-computer-use/eval",
);

/**
 * Copies this checkout's Node runtime, dist/, node_modules/ and signed worker into a guest's
 * `root`. The worker keeps the host's signing identity, so a guest's TCC rows for it (keyed by its
 * designated requirement) survive every new build.
 */
export async function stageBuild(
  checkout: string,
  root: string,
  ssh: (command: string, timeoutMs?: number) => Promise<Exec>,
  rsync: (from: string, to: string) => Promise<void>,
  log: (line: string) => void,
): Promise<void> {
  await ssh(`mkdir -p ${quote(root)}`);
  // The host's Node install (bin/node plus its lib), copied as the guest's runtime.
  const nodeBinary = realpathSync((await run("which", ["node"])).stdout.trim());
  const nodeHome = resolve(nodeBinary, "../..");
  // A Homebrew Node links libraries under /opt/homebrew that the guest does not have.
  const links = (await execLocal("otool", ["-L", nodeBinary])).stdout;
  if (/\/opt\/homebrew|\/usr\/local\/(opt|Cellar)/.test(links))
    throw new Error(
      `${nodeBinary} links Homebrew libraries; use an official Node build (nodejs.org, fnm, nvm)`,
    );
  log("Staging Node, dist/, node_modules/ and the worker into the guest...");
  await rsync(`${nodeHome}/`, `${root}/node/`);
  await rsync(`${resolve(checkout, "dist")}/`, `${root}/dist/`);
  await rsync(`${resolve(checkout, "node_modules")}/`, `${root}/node_modules/`);
  await rsync(
    `${resolve(checkout, "build/macOS Computer Use Worker.app")}`,
    `${root}/`,
  );
  // The guest is disposable and its auto-allow helper answers macOS prompts, so the worker may
  // bring apps forward and may raise the Automation prompt for a script's first use of an app.
  await ssh(
    "defaults write dev.novnski.macos-computer-use.worker ForegroundPolicy always && defaults write dev.novnski.macos-computer-use.worker AutomationPrompt allow",
  );
}

/**
 * Waits until the guest's own server reports Accessibility, Screen Recording and the `always`
 * foreground policy; throws after `waitMs` with what was missing (and `hint`).
 */
export async function guestReady(
  mcp: McpCommand,
  waitMs: number,
  hint = "",
): Promise<void> {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import(
    "@modelcontextprotocol/client/stdio"
  );
  const waitUntil = Date.now() + waitMs;
  for (;;) {
    const client = new Client({ name: "eval-prepare", version: "0.1.0" });
    await client.connect(
      new StdioClientTransport({ ...withFullProfile(mcp), stderr: "pipe" }),
    );
    const reply = await client.callTool({
      name: "macos_permissions",
      arguments: {},
    });
    await client.close();
    const data =
      (
        reply.structuredContent as
          | { data?: Record<string, unknown> }
          | undefined
      )?.data ?? {};
    const policy = JSON.stringify(data.foregroundPolicy ?? "");
    if (
      data.accessibility === true &&
      data.screenRecording === true &&
      policy.includes("always")
    )
      return;
    if (Date.now() > waitUntil)
      throw new Error(
        `guest permissions not ready: ${JSON.stringify({ accessibility: data.accessibility, screenRecording: data.screenRecording, policy })}${hint}`,
      );
    await Bun.sleep(5000);
  }
}

/** Leaves a guest with no app to reopen at its next boot: quits the apps (by signal, since
 * AppleEvents to an app SSH may not script would raise a prompt) and clears loginwindow's
 * relaunch list, which a graceful shutdown with apps open fills even with "Reopen windows" off. */
export const settleGuestScript = [
  "ps -axo pid=,command= | awk '/ \\/(System\\/)?Applications\\/([^\\/]+\\/)?[^\\/]+\\.app\\/Contents\\/MacOS\\// {print $1}' | xargs kill 2>/dev/null",
  "defaults -currentHost delete com.apple.loginwindow TALAppsToRelaunchAtLogin 2>/dev/null",
  "defaults -currentHost write com.apple.loginwindow TALLogoutSavesState -bool false",
  'rm -rf ~/Library/"Saved Application State"/*',
  // Chrome updated itself mid-episode (139 to 155), so Chrome tasks were not repeatable: remove
  // Google's updater agents and the updater itself (the guest has passwordless sudo).
  "launchctl list | awk '/com\\.google\\./ {print $3}' | xargs -n1 launchctl remove 2>/dev/null",
  'rm -f ~/Library/LaunchAgents/com.google.*.plist; rm -rf ~/Library/"Application Support/Google/GoogleUpdater"',
  "sudo -n rm -f /Library/LaunchAgents/com.google.*.plist /Library/LaunchDaemons/com.google.*.plist 2>/dev/null",
  'sudo -n rm -rf /Library/"Application Support/Google/GoogleUpdater" 2>/dev/null',
  "sleep 2; sync; true",
].join("\n");
export const labDefaults = {
  user: "admin",
  keyPath: resolve(runnerState, "ssh/id_ed25519"),
  guestRoot: "/Users/admin/mcu",
};

// ---------------------------------------------------------------- local (mock episodes only)
/**
 * Runs this checkout's MCP server on this Mac with a private worker daemon, like the benchmark.
 * Only the runner's built-in fixture tasks may use it: upstream pre-commands and graders would
 * change the user's Mac.
 */
export class LocalProvider implements Provider {
  readonly name = "local" as const;
  constructor(
    private readonly checkout: string,
    private readonly appPath: string,
  ) {}
  async preflight(): Promise<Check[]> {
    return [
      {
        name: "local server",
        ok: existsSync(resolve(this.checkout, "dist/server.js")),
        detail: resolve(this.checkout, "dist/server.js"),
      },
    ];
  }
  async start(episode: string): Promise<Guest> {
    if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
      throw new Error("Mock fixtures run only inside a test VM");
    const socketDir = await mkdtemp(resolve(tmpdir(), "rn-"));
    const socket = resolve(socketDir, "w.sock");
    const { queryWorker } = await import("../../src/native.js");
    const { removeStoppedSocket, waitForConsentSettled } = await import(
      "../../e2e/test-worker.js"
    );
    return {
      id: `local-${episode}`,
      exec: (command, timeoutMs = 60000, input) =>
        execLocal("/bin/sh", ["-c", command], { timeoutMs, input }),
      mcp: {
        command: "node",
        args: [resolve(this.checkout, "dist/server.js")],
        env: {
          MACOS_COMPUTER_USE_APP_PATH: this.appPath,
          MACOS_COMPUTER_USE_SOCKET_PATH: socket,
          MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
        },
      },
      dispose: async () => {
        await waitForConsentSettled(() => queryWorker("permissions", socket));
        await queryWorker("shutdown_if_idle", socket).catch(() => {});
        await removeStoppedSocket(socket, () =>
          queryWorker("permissions", socket),
        );
      },
    };
  }
}
