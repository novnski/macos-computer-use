import {
  benchmarkTeardown,
  configureGuestRuntime,
  verifyGuestConfiguration,
  verifyLiveBenchmarkOwners,
  verifyStagedBenchmarkProduct,
} from "./lab-product.js";
import { legacySshCommand } from "./legacy-baseline.js";
import type { Build } from "./product.js";

export type { Build } from "./product.js";

// Benchmark family names alias ONE long-lived headless macOS 27 VM.
// No episode, suite, golden or spare disks. See docs/features/reusable-vm.md.
//
// Networking is gvproxy's userspace stack (eval/lab/tart-net.py): the guest's Ethernet frames go
// over a datagram socket to gvproxy, whose connections out are ordinary host sockets. A VPN that
// routes all networks through its tunnel (NordLayer's kill switch, includeAllNetworks) drops
// vmnet's bridge, so UTM and Tart's default NAT guests got no lease; here the guest's traffic goes
// through the VPN like any app's, and its SSH and Chrome debugging port are forwarded to
// 127.0.0.1 on the host.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { assertOnlyTargetRunning } from "../../scripts/vm-policy.js";
import {
  type Check,
  type Exec,
  execLocal,
  type Guest,
  guestReady,
  labDefaults,
  type Provider,
  settleGuestScript,
  stageBuild,
} from "./vm.js";

export type Lab = {
  name: string;
  /** The Tart VM that runs the tasks. */
  vm: string;
  sshPort: number;
  /** Host port forwarded to the guest's Chrome debugging port 9222 (OSWorld's Chrome steps). */
  chromiumPort: number;
};
/** Benchmark names are aliases for one OS target, never separate disks. */
export const labs: Record<string, Lab> = {
  macarena: {
    name: "macarena",
    vm: "mcu-macos-27",
    sshPort: 2202,
    chromiumPort: 29222,
  },
  osworld: {
    name: "osworld",
    vm: "mcu-macos-27",
    sshPort: 2202,
    chromiumPort: 29222,
  },
};
/** gvproxy's static DHCP lease for each lab VM's own MAC (eval/lab/tart-net.py). */
const guestIp = "192.168.127.2";
const stateDir = (lab: Lab) =>
  resolve(homedir(), "Library/Caches/mcu-vm", lab.vm);

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export function sshArgs(lab: Lab): string[] {
  return [
    "-i",
    labDefaults.keyPath,
    "-p",
    String(lab.sshPort),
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
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    `${labDefaults.user}@127.0.0.1`,
  ];
}
/**
 * A guest command in the image's login environment without a login shell: the image's
 * .bash_profile runs `conda shell.bash hook` (1.1 s per command, about ten commands per task), so
 * `lab sync` saves that environment once to ~/.mcu-env and commands source it.
 */
const inLoginEnv = (command: string) =>
  `bash -c ${quote(`. ~/.mcu-env 2>/dev/null; ${command}`)}`;
export const labSsh = (lab: Lab, command: string, timeoutMs = 120000) =>
  execLocal("ssh", [...sshArgs(lab), inLoginEnv(command)], { timeoutMs });
async function rsyncTo(lab: Lab, from: string, to: string): Promise<void> {
  const result = await execLocal(
    "rsync",
    [
      "-a",
      "--delete",
      "-e",
      `ssh ${sshArgs(lab).slice(0, -1).map(quote).join(" ")}`,
      from,
      `${labDefaults.user}@127.0.0.1:${to}`,
    ],
    { timeoutMs: 1800000 },
  );
  if (result.code !== 0)
    throw new Error(`rsync ${from} failed: ${result.stderr}`);
}

/** The launcher, Tart and gvproxy processes when the lab runs. */
function launcherPids(lab: Lab): number[] {
  const file = resolve(stateDir(lab), "pids");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split(/\s+/).map(Number);
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
export const labRunning = (lab: Lab) => {
  const [launcher] = launcherPids(lab);
  if (!Number.isSafeInteger(launcher) || launcher <= 0 || !alive(launcher))
    return false;
  // PID files survive cold stops; a reused PID is not ownership of this VM/network.
  const process = Bun.spawnSync(
    ["ps", "-p", String(launcher), "-o", "command="],
    { stdout: "pipe", stderr: "pipe", timeout: 5000 },
  );
  return (
    process.exitCode === 0 &&
    process.stdout.toString().includes(`tart-net.py ${lab.vm} `)
  );
};

/**
 * Waits for SSH and for the automatic login: SSH answers about two seconds before loginwindow
 * hands the console to the user, and until then the console reads as locked.
 */
async function waitForLogin(lab: Lab, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const login = await labSsh(
      lab,
      '[ "$(stat -f %Su /dev/console)" != root ] && pgrep -x Dock >/dev/null',
      10000,
    );
    if (login.code === 0) return;
    await Bun.sleep(1000);
  }
  throw new Error(
    `${lab.vm}: no login over SSH on 127.0.0.1:${lab.sshPort} after ${timeoutMs / 1000} s`,
  );
}

/** Exposes a host port on 127.0.0.1 for a guest port through gvproxy's API. */
async function expose(lab: Lab, local: number, remote: number) {
  const response = await fetch("http://gvproxy/services/forwarder/expose", {
    unix: resolve(stateDir(lab), "api.sock"),
    method: "POST",
    body: JSON.stringify({
      local: `127.0.0.1:${local}`,
      remote: `${guestIp}:${remote}`,
      protocol: "tcp",
    }),
  } as RequestInit);
  const text = await response.text();
  if (!response.ok && !/already/i.test(text))
    throw new Error(`gvproxy expose ${local}: ${response.status} ${text}`);
}

/** Starts the lab headless (no window, no UTM) unless it runs, and waits for SSH. */
export async function labUp(root: string, lab: Lab): Promise<void> {
  assertOnlyTargetRunning(lab.vm);
  const rows = JSON.parse(
    (await execLocal("tart", ["list", "--format", "json"])).stdout,
  ) as { Name: string; State: string }[];
  if (
    !labRunning(lab) &&
    rows.some((row) => row.Name === lab.vm && row.State === "running")
  )
    throw new Error(
      `${lab.vm} already runs in E2E mode; stop it before switching to benchmark networking`,
    );
  if (!labRunning(lab)) {
    const child = spawn(
      "python3",
      [
        "-I",
        resolve(root, "eval/lab/tart-net.py"),
        lab.vm,
        String(lab.sshPort),
      ],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
  }
  try {
    await waitForLogin(lab, 180000);
  } catch (error) {
    await execLocal("tart", ["stop", lab.vm], { timeoutMs: 60000 });
    throw error;
  }
  await expose(lab, lab.chromiumPort, 9222);
}

/** Shuts the guest down cleanly (Tart's process and gvproxy end with it). */
export async function labDown(lab: Lab): Promise<void> {
  if (!labRunning(lab)) return;
  await labSsh(lab, "sudo -n shutdown -h now", 15000);
  const deadline = Date.now() + 90000;
  while (labRunning(lab) && Date.now() < deadline) await Bun.sleep(1000);
  if (labRunning(lab)) await execLocal("tart", ["stop", lab.vm]);
}

/**
 * Restarts the guest from the host: the hard reset between tasks after an environment failure or a
 * locked screen. A reboot from inside the headless guest (shutdown -r) came back with its console
 * locked and no display online, so every capture and activation failed (round 4's reruns); a cold
 * start of the VM logs in unlocked.
 */
export async function labReboot(root: string, lab: Lab): Promise<void> {
  await labDown(lab);
  await labUp(root, lab);
}

/**
 * Between tasks: what upstream's stop-and-restart clears, without the restart. Quits every app
 * (by signal: AppleEvents from SSH may raise prompts), the previous episode's server and worker,
 * stray system alerts and Finder's windows, and clears loginwindow's relaunch list.
 */
export const softResetScript = [
  "pkill -f '/mcu/macOS Computer Use Worker.app/Contents/MacOS/[m]cu-server' 2>/dev/null",
  "pkill -f '/Users/admin/mcu/legacy/dist/[s]erver.js' 2>/dev/null",
  "pkill -x macos-computer-use-worker 2>/dev/null",
  "pkill -x UserNotificationCenter 2>/dev/null",
  "pkill -x 'System Settings' 2>/dev/null",
  settleGuestScript,
  "sleep 1",
  "ps -axo pid=,command= | awk '/ \\/(System\\/)?Applications\\/([^\\/]+\\/)?[^\\/]+\\.app\\/Contents\\/MacOS\\// {print $1}' | xargs kill -9 2>/dev/null",
  "killall Finder 2>/dev/null",
  "sleep 1",
  // Killed apps reopen their last windows and autosaved untitled documents on the next launch
  // (smoke-2: Preview came up behind an earlier task's "Untitled" save sheet); upstream starts
  // every task from a snapshot where none of that exists.
  "rm -rf ~/Library/Saved\\ Application\\ State/* ~/Library/Autosave\\ Information/* ~/Library/Containers/*/Data/Library/Saved\\ Application\\ State/* ~/Library/Containers/*/Data/Library/Autosave\\ Information/* 2>/dev/null",
  "true",
].join("\n");

/**
 * Saves the login environment for inLoginEnv. One MacArena grader (6b2f9a53) runs bare `python`,
 * which the image lacks; its PyPDF2 lives in Homebrew's python3, so a `python` link to that goes
 * last on PATH (a real `python` still wins).
 */
const saveEnvScript = [
  'command -v python >/dev/null || { mkdir -p ~/.mcu-bin && ln -sf "$(command -v python3)" ~/.mcu-bin/python; }',
  'export PATH="$PATH:$HOME/.mcu-bin"',
  "export -p | grep -v -E '^declare -x (PWD|OLDPWD|SHLVL|_|SSH_[A-Z_]+)=' > ~/.mcu-env",
].join("; ");

export const noLockScript = [
  "defaults -currentHost write com.apple.screensaver idleTime -int 0",
  "defaults write com.apple.screensaver idleTime -int 0",
  "sudo -n pmset -a displaysleep 0 sleep 0 >/dev/null 2>&1",
  "true",
].join("\n");
/** True while the guest's console is locked (screen saver password, lock screen). */
async function screenLocked(lab: Lab): Promise<boolean> {
  const read = await labSsh(
    lab,
    "ioreg -n Root -d1 | grep -c '\"IOConsoleLocked\" = Yes'",
    30000,
  );
  return read.stdout.trim() !== "0" && read.stdout.trim() !== "";
}

/** Copies this checkout's build into the running lab and checks its grants and policy. */
export async function labSync(
  root: string,
  lab: Lab,
  build: Build,
  log: (line: string) => void,
): Promise<void> {
  const guestRoot = labDefaults.guestRoot;
  await labSsh(lab, softResetScript, 60000);
  await stageBuild(
    root,
    guestRoot,
    (command, timeoutMs) => labSsh(lab, command, timeoutMs ?? 600000),
    (from, to) => rsyncTo(lab, from, to),
    log,
    build,
  );
  await rsyncTo(
    lab,
    resolve(root, "eval/lab/refresh.sh"),
    `${guestRoot}/refresh.sh`,
  );
  // The login environment, once (see inLoginEnv); a login shell, not this file, writes it.
  const env = await execLocal(
    "ssh",
    [...sshArgs(lab), `bash -lc ${quote(saveEnvScript)}`],
    { timeoutMs: 60000 },
  );
  if (env.code !== 0)
    throw new Error(
      `${lab.vm}: saving the login environment failed: ${env.stderr}`,
    );
  // A long-lived guest must never lock its screen: the screen saver starts after 20 idle minutes
  // and asks for the password, and on a locked screen loginwindow owns the front, so every
  // activation and frontmost check fails (the OSWorld lab after an idle stretch).
  await labSsh(lab, noLockScript, 30000);
  // The previous build's server and worker must not answer for the new one.
  await labSsh(lab, softResetScript, 60000);
  await guestReady(labGuest(lab, "sync", build).mcp, 60000, "", () =>
    verifyLiveBenchmarkOwners(guestRoot, build, (command, timeout) =>
      labSsh(lab, command, timeout),
    ),
  );
  const record = { ...build, syncedAt: new Date().toISOString(), lab: lab.vm };
  await labSsh(
    lab,
    `cat > ${quote(`${guestRoot}/BASE.json`)} <<'EOF'\n${JSON.stringify(record)}\nEOF`,
  );
  await recordFingerprint(lab);
  log(`${lab.vm}: build ${build.commit} synced and granted.`);
}

/**
 * The guest's installed apps, as a fingerprint. Tasks can delete apps (1dac89be moved Chrome to
 * the Trash while "removing it from the Dock"), and in a reused VM that breaks every later task
 * that needs them; a changed fingerprint restores missing apps from the file baseline.
 */
const fingerprintCommand =
  "ls /Applications /Applications/Utilities /System/Applications /System/Applications/Utilities 2>/dev/null | md5";
const fingerprintFile = (lab: Lab) => resolve(stateDir(lab), "apps.md5");
async function recordFingerprint(lab: Lab): Promise<void> {
  const read = await labSsh(lab, fingerprintCommand, 30000);
  if (read.code === 0)
    await Bun.write(fingerprintFile(lab), read.stdout.trim());
}
async function drifted(lab: Lab): Promise<boolean> {
  if (!existsSync(fingerprintFile(lab))) return false;
  const read = await labSsh(lab, fingerprintCommand, 30000);
  return (
    read.code === 0 &&
    read.stdout.trim() !== readFileSync(fingerprintFile(lab), "utf8").trim()
  );
}

/** Restore the bounded application/user baseline in place, then reinstall the built product. */
export async function labReset(
  root: string,
  lab: Lab,
  build: Build,
  log: (line: string) => void,
): Promise<void> {
  await labUp(root, lab);
  // Only the restore script is needed before restoring the baseline. Staging the whole
  // product here would immediately discard it and repeat the same sync after reboot.
  await rsyncTo(
    lab,
    resolve(root, "eval/lab/refresh.sh"),
    `${labDefaults.guestRoot}/refresh.sh`,
  );
  await labSsh(lab, softResetScript, 60000);
  const restored = await labSsh(
    lab,
    `bash ${quote(`${labDefaults.guestRoot}/refresh.sh`)} restore`,
    600000,
  );
  if (restored.code !== 0)
    throw new Error(`In-place restore failed: ${restored.stderr}`);
  await labReboot(root, lab);
  await labSync(root, lab, build, log);
}

/** The build the lab's guest holds (BASE.json, written by labSync or prepare-base). */
export async function labBuild(lab: Lab): Promise<Partial<Build>> {
  const read = await labSsh(
    lab,
    `cat ${quote(`${labDefaults.guestRoot}/BASE.json`)}`,
  );
  try {
    return JSON.parse(read.stdout) as Partial<Build>;
  } catch {
    return {};
  }
}

function labGuest(lab: Lab, id: string, build?: Build): Guest {
  const root = labDefaults.guestRoot;
  const app = `${root}/macOS Computer Use Worker.app`;
  return {
    id,
    address: "127.0.0.1",
    chromiumPort: lab.chromiumPort,
    exec: (
      command: string,
      timeoutMs = 120000,
      input?: string,
    ): Promise<Exec> =>
      execLocal("ssh", [...sshArgs(lab), inLoginEnv(command)], {
        timeoutMs,
        input,
      }),
    mcp: {
      command: "ssh",
      args: [
        "-T",
        ...sshArgs(lab),
        build?.runtime === "legacy-baseline"
          ? legacySshCommand(root)
          : `env MACOS_COMPUTER_USE_TOOL_PROFILE=core MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE=${quote(`${root}/foreground-policy.json`)} MACOS_COMPUTER_USE_E2E_RUNTIME=rust MACOS_COMPUTER_USE_MIGRATION_PROBE=0 MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER=1 MACOS_COMPUTER_USE_APP_PATH=${quote(app)} ${quote(`${app}/Contents/MacOS/mcu`)} mcp`,
      ],
    },
    dispose: async () => {},
  };
}

/** Runs every episode in one long-lived lab VM, one after another. */
export class LabProvider implements Provider {
  readonly name = "lab" as const;
  constructor(
    private readonly root: string,
    private readonly lab: Lab,
    private readonly expected?: Build,
  ) {}
  async preflight(): Promise<Check[]> {
    const checks: Check[] = [];
    const running = labRunning(this.lab);
    checks.push({
      name: "lab VM",
      ok: running,
      detail: running
        ? `${this.lab.vm} runs (SSH 127.0.0.1:${this.lab.sshPort})`
        : `${this.lab.vm} is not running: bun eval/runner.ts lab up ${this.lab.name}`,
    });
    if (!running) return checks;
    const held = await labBuild(this.lab);
    const matches =
      !this.expected ||
      (held.runtime === this.expected.runtime &&
        held.version === 2 &&
        held.cliBuildId === this.expected.cliBuildId &&
        held.manifestSha256 === this.expected.manifestSha256 &&
        held.serverTree === this.expected.serverTree &&
        held.workerBuildId === this.expected.workerBuildId &&
        (this.expected.runtime !== "legacy-baseline" || !!held.guestNode));
    checks.push({
      name: "lab build",
      ok: matches,
      detail: matches
        ? `guest holds ${held.commit}`
        : `guest holds ${held.commit ?? "no build"}, this checkout is ${this.expected?.commit}: bun eval/runner.ts lab sync ${this.lab.name}`,
    });
    if (matches && this.expected) {
      if (this.expected.runtime === "legacy-baseline")
        this.expected.guestNode = held.guestNode;
      try {
        this.expected.ownerProbe = await verifyStagedBenchmarkProduct(
          this.root,
          labDefaults.guestRoot,
          this.expected,
          held.ownerProbe,
          (command, timeout) => labSsh(this.lab, command, timeout),
        );
      } catch (error) {
        checks.push({
          name: "lab Rust executable identity",
          ok: false,
          detail: String(error),
        });
      }
    }
    return checks;
  }
  async start(episode: string): Promise<Guest> {
    const expected = this.expected;
    if (!expected?.ownerProbe)
      throw new Error(
        "Benchmark episode requires verified product and kernel probe",
      );
    await labUp(this.root, this.lab);
    // A retry after an environment failure gets the full restart upstream gives every task, and a
    // locked screen gets one too (the images log in automatically).
    if (/-[2-9]$/.test(episode) || (await screenLocked(this.lab))) {
      await labReboot(this.root, this.lab);
      await labSsh(this.lab, noLockScript, 30000);
    }
    const reset = await labSsh(this.lab, softResetScript, 60000);
    if (reset.code !== 0 && reset.code !== 1)
      throw new Error(
        `${this.lab.vm}: reset failed: ${reset.stderr.slice(-300)}`,
      );
    // Restore bounded settings/app state in this disk; unresolved readiness stops the run.
    const locked = await screenLocked(this.lab);
    if (locked || (await drifted(this.lab))) {
      console.log(
        `${this.lab.vm}: ${locked ? "screen still locked" : "installed apps changed"}; restoring the in-place baseline`,
      );
      await labReset(this.root, this.lab, expected, (line) =>
        console.log(line),
      );
      if ((await screenLocked(this.lab)) || (await drifted(this.lab)))
        throw new Error(
          `${this.lab.vm}: recovery did not restore readiness; stopping this benchmark`,
        );
    }
    const settings = await labSsh(
      this.lab,
      "bash /Users/admin/mcu/refresh.sh settings",
      120000,
    );
    if (settings.code !== 0)
      throw new Error(`Benchmark settings reset failed: ${settings.stderr}`);
    const ssh = (command: string, timeout?: number) =>
      labSsh(this.lab, command, timeout);
    const probe = await verifyStagedBenchmarkProduct(
      this.root,
      labDefaults.guestRoot,
      expected,
      expected.ownerProbe,
      ssh,
    );
    await configureGuestRuntime(labDefaults.guestRoot, expected, ssh);
    const guest = labGuest(this.lab, `${this.lab.vm}-${episode}`, expected);
    guest.verifyBenchmarkConfiguration = async () => {
      await verifyStagedBenchmarkProduct(
        this.root,
        labDefaults.guestRoot,
        expected,
        probe,
        ssh,
      );
      return {
        ...(await verifyGuestConfiguration(
          labDefaults.guestRoot,
          expected,
          ssh,
        )),
        ownerProbe: probe,
      };
    };
    guest.dispose = benchmarkTeardown(
      labDefaults.guestRoot,
      expected,
      probe,
      ssh,
      episode,
    );
    return guest;
  }
}
