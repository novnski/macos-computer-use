// Task environments for the live runner (docs/features/evaluation.md, "Live MacArena runner").
// UtmProvider runs each episode in a fresh APFS clone of a prepared MacArena UTM image and talks to
// it over SSH with a dedicated key; LocalProvider exists only for the mock episode and runs the
// built-in fixture tasks on this Mac. Nothing here stops, clones or deletes a Tart VM.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
  name: "utm" | "local" | "lab";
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

// ---------------------------------------------------------------- UTM
export type UtmOptions = {
  /** Prepared clone source (our worker staged and granted, foreground policy always). */
  base: string;
  user: string;
  keyPath: string;
  /** Where this checkout's server, worker and Node runtime live in the guest. */
  guestRoot: string;
  readyTimeoutMs: number;
  /** Folder holding the sources, bases and episode clones as APFS file clones (one volume, such as
   * an external SSD); UTM's own container when unset. `utmctl clone` always copies into the
   * container, which is a full copy when the source lives on another volume. */
  vmDir?: string;
  /** Host build that episodes must match (see BASE.json written by prepareBase). */
  expectedBuild?: { commit: string; serverTree: string; workerBuildId: string };
};
/** The prepared base for each image: MacArena tasks use MacArena.utm, the OSWorld and
 * macOSWorld ports use osworld.utm (MacArena's bucket README). */
export const osworldBase = "osworld-mcu-base";
/** Where prepare-base records which build a base holds (the MacArena base keeps base.json). */
export const baseRecordPath = (base: string) =>
  resolve(
    runnerState,
    base === "macarena-mcu-base" ? "base.json" : `base-${base}.json`,
  );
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
export const defaultUtm: UtmOptions = {
  base: "macarena-mcu-base",
  user: "admin",
  keyPath: resolve(runnerState, "ssh/id_ed25519"),
  guestRoot: "/Users/admin/mcu",
  readyTimeoutMs: 240000,
  vmDir: process.env.MCU_EVAL_VM_DIR || undefined,
};
export const episodePrefix = "mcu-ep-";

function utmctlPath(): string | undefined {
  for (const candidate of [
    "/Applications/UTM.app/Contents/MacOS/utmctl",
    "/opt/homebrew/bin/utmctl",
    "/usr/local/bin/utmctl",
  ])
    if (existsSync(candidate)) return candidate;
  return undefined;
}

/**
 * A connected VPN whose profile sets includeAllNetworks (a "kill switch") makes macOS drop the
 * guests' traffic on the vmnet bridge: no DHCP lease, no SSH. Its excludeLocalNetworks does not
 * cover that bridge, and bridging over Wi-Fi gets no lease either. Reads the system's
 * Network Extension configurations (NSKeyedArchiver plist, world-readable).
 */
async function vpnCheck(): Promise<Check> {
  const listing = await execLocal("scutil", ["--nc", "list"]);
  const connected = [
    ...listing.stdout.matchAll(
      /\(Connected\)\s+([0-9A-F-]{36})[^"]*"([^"]+)"/g,
    ),
  ].map((match) => ({ id: match[1], name: match[2] }));
  if (!connected.length)
    return { name: "VPN", ok: true, detail: "no VPN connected" };
  const script = [
    "import plistlib, sys, uuid",
    'd = plistlib.load(open("/Library/Preferences/com.apple.networkextension.plist", "rb"))',
    'o = d["$objects"]',
    "r = lambda x: o[x.data] if isinstance(x, plistlib.UID) else x",
    "for c in o:",
    '    if isinstance(c, dict) and "Identifier" in c and "VPN" in c:',
    '        ident = r(c["Identifier"]); vpn = r(c["VPN"]); proto = r(vpn.get("Protocol")) if isinstance(vpn, dict) else None',
    '        if isinstance(ident, dict) and isinstance(proto, dict) and "NS.uuidbytes" in ident:',
    '            print(str(uuid.UUID(bytes=ident["NS.uuidbytes"])).upper(), r(proto.get("IncludeAllNetworks", False)))',
  ].join("\n");
  const flags = await execLocal("/usr/bin/python3", ["-I", "-c", script]);
  const blocking = connected.filter((vpn) =>
    flags.stdout.includes(`${vpn.id} True`),
  );
  return blocking.length
    ? {
        name: "VPN",
        ok: false,
        detail: `${blocking.map((vpn) => vpn.name).join(", ")} routes all networks through the tunnel (a kill switch), which blocks the guests' DHCP and SSH: turn that VPN setting off or disconnect it for the run`,
      }
    : {
        name: "VPN",
        ok: true,
        detail: `${connected.map((vpn) => vpn.name).join(", ")} connected; guests stay reachable`,
      };
}

export class UtmProvider implements Provider {
  readonly name = "utm" as const;
  constructor(private readonly options: UtmOptions = defaultUtm) {}

  private async utmctl(args: string[], timeoutMs = 120000): Promise<Exec> {
    const binary = utmctlPath();
    if (!binary)
      throw new Error(
        "utmctl not found; install UTM (brew install --cask utm)",
      );
    return execLocal(binary, args, { timeoutMs });
  }
  private sshArgs(ip: string): string[] {
    return [
      "-i",
      this.options.keyPath,
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "LogLevel=ERROR",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "ServerAliveInterval=15",
      // Never share a connection: episode clones reuse addresses with new host keys, and a user's
      // `ControlMaster auto` (keyed by user@host) sent sessions to a stale master of a deleted
      // guest or to the other runner's guest ("Connection closed" mid-episode).
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      `${this.options.user}@${ip}`,
    ];
  }
  async listVms(): Promise<{ name: string; state: string }[]> {
    const listing = await this.utmctl(["list"]);
    // "UUID  Status  Name" rows.
    return listing.stdout
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 3)
      .map((parts) => ({ state: parts[1], name: parts.slice(2).join(" ") }));
  }
  private bundle(vm: string): string {
    return this.options.vmDir
      ? resolve(this.options.vmDir, `${vm}.utm`)
      : resolve(
          homedir(),
          `Library/Containers/com.utmapp.UTM/Data/Documents/${vm}.utm`,
        );
  }
  /**
   * Copies `source` as `name`. With vmDir: an APFS file clone (instant, shares blocks) given its own
   * UUID and a random MAC address (clones sharing a MAC got the same DHCP lease), registered by
   * opening it in UTM. Without: `utmctl clone`, which keeps the source's MAC.
   */
  private async cloneVm(source: string, name: string): Promise<void> {
    if (!this.options.vmDir) {
      const clone = await this.utmctl(["clone", source, "--name", name]);
      if (clone.code !== 0)
        throw new Error(`utmctl clone failed: ${clone.stderr}`);
      return;
    }
    const from = this.bundle(source);
    const to = this.bundle(name);
    if (!existsSync(from))
      throw new Error(`${from} not found: --vm-dir must hold the source`);
    if (existsSync(to)) {
      if (!name.startsWith(episodePrefix))
        throw new Error(`${to} already exists`);
      await rm(to, { recursive: true, force: true });
    }
    const copy = await execLocal("cp", ["-cR", from, to]);
    if (copy.code !== 0)
      throw new Error(`cp -c ${from} failed: ${copy.stderr}`);
    const mac = [
      "52",
      "54",
      ...randomBytes(4).toString("hex").match(/../g)!,
    ].join(":");
    for (const [key, value] of [
      ["Information.Name", name],
      ["Information.UUID", randomUUID().toUpperCase()],
      ["Network.0.MacAddress", mac],
    ]) {
      const set = await execLocal("plutil", [
        "-replace",
        key,
        "-string",
        value,
        resolve(to, "config.plist"),
      ]);
      if (set.code !== 0)
        throw new Error(`plutil ${key} failed: ${set.stderr}`);
    }
    await execLocal("open", ["-g", "-a", "UTM", to]);
    const deadline = Date.now() + 60000;
    while (!(await this.listVms()).some((vm) => vm.name === name)) {
      if (Date.now() > deadline)
        throw new Error(`UTM did not register ${to} within a minute`);
      await Bun.sleep(1000);
    }
  }
  /** UTM keeps a stopped VM's window open; nothing the runner stops should stay on screen. */
  private async closeWindow(vm: string): Promise<void> {
    await execLocal("osascript", [
      "-e",
      `if application "UTM" is running then tell application "UTM" to close (every window whose name is ${JSON.stringify(vm)})`,
    ]);
  }
  private async deleteVm(vm: string): Promise<void> {
    await this.utmctl(["stop", vm]).catch(() => undefined);
    await this.closeWindow(vm);
    await this.utmctl(["delete", vm]).catch(() => undefined);
    if (this.options.vmDir && vm.startsWith(episodePrefix))
      await rm(this.bundle(vm), { recursive: true, force: true });
  }
  /** Running macOS guests across Tart and UTM (Virtualization.framework allows two). */
  async runningMacGuests(): Promise<{ tart: string[]; utm: string[] }> {
    const tart = await execLocal("tart", ["list", "--format", "json"], {
      timeoutMs: 20000,
    });
    let tartRunning: string[] = [];
    try {
      tartRunning = (
        JSON.parse(tart.stdout || "[]") as {
          Name: string;
          State: string;
          Running?: boolean;
        }[]
      )
        .filter((vm) => vm.State === "running" || vm.Running === true)
        .map((vm) => vm.Name);
    } catch {
      tartRunning = [];
    }
    const utm = utmctlPath()
      ? (await this.listVms())
          .filter((vm) => vm.state === "started")
          .map((vm) => vm.name)
      : [];
    return { tart: tartRunning, utm };
  }
  async preflight(): Promise<Check[]> {
    const checks: Check[] = [];
    const binary = utmctlPath();
    checks.push({
      name: "utmctl",
      ok: Boolean(binary),
      detail: binary ?? "install UTM: brew install --cask utm",
    });
    checks.push({
      name: "ssh key",
      ok: existsSync(this.options.keyPath),
      detail: existsSync(this.options.keyPath)
        ? this.options.keyPath
        : `run: bun eval/runner.ts keygen (creates ${this.options.keyPath})`,
    });
    if (binary) {
      const vms = await this.listVms();
      const base = vms.find((vm) => vm.name === this.options.base);
      checks.push({
        name: "prepared base image",
        ok: Boolean(base) && base?.state !== "started",
        detail: base
          ? `${this.options.base} (${base.state})`
          : `missing; run: bun eval/runner.ts prepare-base --source <imported MacArena VM>`,
      });
      const leftovers = vms
        .filter((vm) => vm.name.startsWith(episodePrefix))
        .map((vm) => vm.name);
      checks.push({
        name: "leftover episode clones",
        ok: leftovers.length === 0,
        detail: leftovers.length
          ? `${leftovers.join(", ")} (removed by the next run)`
          : "none",
      });
    }
    const guests = await this.runningMacGuests();
    const running = guests.tart.length + guests.utm.length;
    checks.push({
      name: "macOS guest capacity",
      ok: running < 2,
      detail: `${running} running (Tart: ${guests.tart.join(", ") || "none"}; UTM: ${guests.utm.join(", ") || "none"}); an episode needs one free slot. Stop a Tart VM yourself if needed; the runner never does.`,
    });
    checks.push(await vpnCheck());
    const df = await execLocal("df", ["-k", this.options.vmDir ?? homedir()]);
    const freeKb = Number(df.stdout.split("\n")[1]?.split(/\s+/)[3] ?? 0);
    checks.push({
      name: "free disk",
      ok: freeKb > 30 * 1024 * 1024,
      detail: `${Math.round(freeKb / 1024 / 1024)} GB free (episodes need ~30 GB of headroom for clone writes)`,
    });
    if (this.options.expectedBuild) {
      const base = await readFile(
        baseRecordPath(this.options.base),
        "utf8",
      ).catch(() => "");
      const recorded = base
        ? (JSON.parse(base) as {
            commit?: string;
            serverTree?: string;
            workerBuildId?: string;
          })
        : {};
      // Bases prepared before serverTree was recorded: read it from their commit.
      const recordedTree =
        recorded.serverTree ??
        (recorded.commit
          ? (
              await execLocal("git", ["rev-parse", `${recorded.commit}:src`])
            ).stdout.trim()
          : undefined);
      checks.push({
        name: "base matches host build",
        ok:
          recordedTree === this.options.expectedBuild.serverTree &&
          recorded.workerBuildId === this.options.expectedBuild.workerBuildId,
        detail: `base ${recorded.commit ?? "unknown"} / ${recorded.workerBuildId ?? "unknown"}, host ${this.options.expectedBuild.commit} / ${this.options.expectedBuild.workerBuildId}`,
      });
    }
    return checks;
  }
  /** Removes episode clones a killed runner left behind (our own `mcu-ep-` VMs only). */
  async removeLeftovers(): Promise<string[]> {
    const removed: string[] = [];
    for (const vm of await this.listVms()) {
      if (!vm.name.startsWith(episodePrefix)) continue;
      await this.deleteVm(vm.name);
      removed.push(vm.name);
    }
    // Clone bundles a killed runner left unregistered.
    if (this.options.vmDir)
      for (const entry of await readdir(this.options.vmDir).catch(() => []))
        if (entry.startsWith(episodePrefix) && entry.endsWith(".utm")) {
          await rm(resolve(this.options.vmDir, entry), {
            recursive: true,
            force: true,
          });
          removed.push(entry);
        }
    return removed;
  }
  private async macAddress(vm: string): Promise<string | undefined> {
    const plist = resolve(this.bundle(vm), "config.plist");
    const value = await execLocal("plutil", [
      "-extract",
      "Network.0.MacAddress",
      "raw",
      plist,
    ]);
    return value.code === 0 ? value.stdout.trim().toLowerCase() : undefined;
  }
  /** utmctl ip-address first, then the host's DHCP lease for the VM's MAC address. */
  async ipAddress(vm: string, deadline: number): Promise<string> {
    while (Date.now() < deadline) {
      const direct = await this.utmctl(["ip-address", vm], 20000).catch(
        () => undefined,
      );
      const ip = direct?.stdout
        .split("\n")
        .map((line) => line.trim())
        .find((line) => /^\d+\.\d+\.\d+\.\d+$/.test(line));
      if (ip) return ip;
      const mac = await this.macAddress(vm);
      if (mac) {
        const leases = await readFile("/var/db/dhcpd_leases", "utf8").catch(
          () => "",
        );
        const normalized = mac
          .split(":")
          .map((part) => part.replace(/^0/, ""))
          .join(":");
        for (const block of leases.split("}")) {
          if (!block.includes(`hw_address=1,${normalized}`)) continue;
          const lease = block.match(/ip_address=([\d.]+)/)?.[1];
          if (lease) return lease;
        }
      }
      await Bun.sleep(3000);
    }
    throw new Error(`no IP address for ${vm} before the deadline`);
  }
  async waitForSsh(ip: string, deadline: number): Promise<void> {
    while (Date.now() < deadline) {
      const probe = await execLocal("ssh", [...this.sshArgs(ip), "true"], {
        timeoutMs: 15000,
      });
      if (probe.code === 0) return;
      await Bun.sleep(3000);
    }
    throw new Error(`SSH to ${ip} not ready before the deadline`);
  }
  private guestFor(
    vm: string,
    ip: string,
    dispose: () => Promise<void>,
  ): Guest {
    const options = this.options;
    const sshArgs = this.sshArgs(ip);
    const app = `${options.guestRoot}/macOS Computer Use Worker.app`;
    return {
      id: vm,
      address: ip,
      exec: (command, timeoutMs = 120000, input) =>
        execLocal("ssh", [...sshArgs, `bash -lc ${quote(command)}`], {
          timeoutMs,
          input,
        }),
      mcp: {
        command: "ssh",
        args: [
          "-T",
          ...sshArgs,
          `env MACOS_COMPUTER_USE_APP_PATH=${quote(app)} MACOS_COMPUTER_USE_WORKER_MODE=daemon ${quote(`${options.guestRoot}/node/bin/node`)} ${quote(`${options.guestRoot}/dist/server.js`)}`,
        ],
      },
      dispose,
    };
  }
  async start(episode: string): Promise<Guest> {
    const vm = `${episodePrefix}${episode}`.slice(0, 60);
    const guests = await this.runningMacGuests();
    if (guests.tart.length + guests.utm.length >= 2)
      throw new Error(
        `no free macOS guest slot (Tart: ${guests.tart.join(", ") || "none"}; UTM: ${guests.utm.join(", ") || "none"})`,
      );
    // A kill-switch VPN would leave the guest without a lease: wait it out instead of failing.
    for (
      let vpn = await vpnCheck(), since = Date.now();
      !vpn.ok;
      vpn = await vpnCheck()
    ) {
      if (Date.now() - since > 4 * 3600000) throw new Error(vpn.detail);
      console.error(`waiting before ${vm}: ${vpn.detail}`);
      await Bun.sleep(60000);
    }
    const dispose = () => this.deleteVm(vm);
    try {
      await this.cloneVm(this.options.base, vm);
      // --hide keeps UTM's library window closed; the VM's own window shows while it runs.
      const started = await this.utmctl(["start", "--hide", vm]);
      if (started.code !== 0)
        throw new Error(`utmctl start failed: ${started.stderr}`);
      const deadline = Date.now() + this.options.readyTimeoutMs;
      const ip = await this.ipAddress(vm, deadline);
      await this.waitForSsh(ip, deadline);
      return this.guestFor(vm, ip, dispose);
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  /** One key-only SSH probe. */
  async keyWorks(ip: string): Promise<boolean> {
    return (
      (
        await execLocal("ssh", [...this.sshArgs(ip), "true"], {
          timeoutMs: 15000,
        })
      ).code === 0
    );
  }
  /**
   * Appends the runner's public key to the guest's authorized_keys, logging in with the image's
   * password through SSH_ASKPASS (read from this process's environment, never a command line or
   * a file in the repository). Retries until sshd answers or the deadline passes.
   */
  async installKey(
    ip: string,
    password: string,
    deadline: number,
  ): Promise<void> {
    const publicKey = await readFile(`${this.options.keyPath}.pub`, "utf8");
    const dir = await mkdtemp(resolve(tmpdir(), "askpass-"));
    const askpass = resolve(dir, "askpass.sh");
    await writeFile(
      askpass,
      '#!/bin/sh\nprintf "%s\\n" "$MCU_GUEST_PASSWORD"\n',
      { mode: 0o700 },
    );
    try {
      let last = "";
      while (Date.now() < deadline) {
        const result = await execLocal(
          "ssh",
          [
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
            "-o",
            "NumberOfPasswordPrompts=1",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-o",
            "LogLevel=ERROR",
            "-o",
            "ConnectTimeout=5",
            `${this.options.user}@${ip}`,
            "umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys",
          ],
          {
            input: publicKey,
            timeoutMs: 30000,
            env: {
              SSH_ASKPASS: askpass,
              SSH_ASKPASS_REQUIRE: "force",
              DISPLAY: "none",
              MCU_GUEST_PASSWORD: password,
            },
          },
        );
        if (result.code === 0 && (await this.keyWorks(ip))) return;
        last = result.stderr.trim().slice(-300);
        await Bun.sleep(5000);
      }
      throw new Error(
        `could not install the SSH key before the deadline: ${last}`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * One-time, user-approved: clones the imported MacArena VM into the base image, stages this
   * checkout, grants the worker (automatically only with SIP off and passwordless sudo) and sets
   * the foreground policy. Leaves the base stopped.
   */
  async prepareBase(
    source: string,
    checkout: string,
    build: { commit: string; serverTree: string; workerBuildId: string },
    log: (line: string) => void,
    password: string,
    waitForGrant = false,
  ): Promise<void> {
    const vms = await this.listVms();
    // With vmDir the source is read as a file and need not be registered in UTM.
    if (
      this.options.vmDir
        ? !existsSync(this.bundle(source))
        : !vms.some((vm) => vm.name === source)
    )
      throw new Error(`UTM VM ${source} not found`);
    if (vms.some((vm) => vm.name === this.options.base))
      throw new Error(
        `${this.options.base} already exists; delete it in UTM to prepare again`,
      );
    await this.cloneVm(source, this.options.base);
    await this.utmctl(["start", "--hide", this.options.base]);
    const deadline = Date.now() + 20 * 60000;
    const ip = await this.ipAddress(this.options.base, deadline);
    log(`Guest ${this.options.base} is at ${ip}.`);
    if (!(await this.keyWorks(ip))) {
      log(
        "Installing the runner's SSH key with the image's password (through SSH_ASKPASS; never on a command line)...",
      );
      await this.installKey(ip, password, deadline);
    }
    await this.waitForSsh(ip, deadline);
    const ssh = (command: string, timeoutMs = 600000) =>
      execLocal("ssh", [...this.sshArgs(ip), `bash -lc ${quote(command)}`], {
        timeoutMs,
      });
    const rsync = async (from: string, to: string) => {
      const result = await execLocal(
        "rsync",
        [
          "-a",
          "--delete",
          "-e",
          `ssh ${this.sshArgs(ip).slice(0, -1).map(quote).join(" ")}`,
          from,
          `${this.options.user}@${ip}:${to}`,
        ],
        { timeoutMs: 1800000 },
      );
      if (result.code !== 0)
        throw new Error(`rsync ${from} failed: ${result.stderr}`);
    };
    const root = this.options.guestRoot;
    // The worker targets macOS 14.2; the MacArena image's version is not published.
    const version = (await ssh("sw_vers -productVersion")).stdout.trim();
    const [major, minor = 0] = version.split(".").map(Number);
    if (!(major > 14 || (major === 14 && minor >= 2)))
      throw new Error(
        `guest runs macOS ${version || "unknown"}; the worker needs 14.2 or later`,
      );
    log(`Guest macOS ${version}.`);
    await stageBuild(checkout, root, ssh, rsync, log);
    const sip = await ssh("csrutil status");
    const sipOff = /disabled/i.test(sip.stdout);
    if (sipOff) {
      log(
        "SIP is off: writing the worker's TCC rows in the guest (sudo reads the password from stdin).",
      );
      const app = `${root}/macOS Computer Use Worker.app`;
      const db = '"/Library/Application Support/com.apple.TCC/TCC.db"';
      const services = [
        "kTCCServiceAccessibility",
        "kTCCServiceScreenCapture",
        "kTCCServicePostEvent",
      ];
      const script = [
        "set -e",
        `req=$(codesign -d -r- ${quote(app)} 2>&1 | sed -n 's/^designated => //p')`,
        'echo "$req" | csreq -r- -b /tmp/tcc.csreq',
        "hex=$(xxd -p /tmp/tcc.csreq | tr -d '\\n')",
        ...services.map(
          (service) =>
            `sqlite3 ${db} "INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq, flags) VALUES ('${service}', 'dev.novnski.macos-computer-use.worker', 0, 2, 3, 1, X'$hex', 0);"`,
        ),
        "killall tccd || true",
      ].join("\n");
      // First stdin line is sudo's password; the rest is the script bash reads.
      const grant = await execLocal(
        "ssh",
        [...this.sshArgs(ip), "sudo -S -p '' bash -s"],
        {
          input: `${password}\n${script}\n`,
          timeoutMs: 120000,
        },
      );
      if (grant.code !== 0)
        throw new Error(`TCC grant failed: ${grant.stderr.slice(-500)}`);
    } else if (!waitForGrant) {
      // SIP on: the grants may already be in the image (written offline into its disk), so check.
      log(
        "SIP is on: checking for grants already in the image (written offline).",
      );
    } else {
      log(
        `Waiting up to 20 minutes for the manual grant of "macOS Computer Use Worker" (${root}) in the guest's System Settings...`,
      );
    }
    // Readiness through our own server in the guest: both permissions and the policy.
    await guestReady(
      this.guestFor(this.options.base, ip, async () => {}).mcp,
      sipOff || waitForGrant ? 20 * 60000 : 60000,
      sipOff || waitForGrant
        ? ""
        : `. The guest has SIP on and no grants: write them into the stopped image's disk, or delete ${this.options.base} and rerun with --wait-for-grant to allow "macOS Computer Use Worker" (${root}) in its UTM window`,
    );
    const record = {
      ...build,
      preparedAt: new Date().toISOString(),
      source,
      base: this.options.base,
    };
    await ssh(
      `cat > ${quote(`${root}/BASE.json`)} <<'EOF'\n${JSON.stringify(record)}\nEOF`,
    );
    await mkdir(runnerState, { recursive: true });
    await writeFile(
      baseRecordPath(this.options.base),
      JSON.stringify(record, null, 2),
    );
    // Every episode boots this disk: apps left running (or in loginwindow's relaunch list from an
    // earlier shutdown) would open in front of every task.
    await ssh(settleGuestScript, 120000);
    await this.utmctl(["stop", this.options.base]);
    await this.closeWindow(this.options.base);
    log(`Base ${this.options.base} prepared from ${source} and stopped.`);
  }
}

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
