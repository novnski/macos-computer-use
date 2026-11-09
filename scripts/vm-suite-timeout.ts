// Guest-only bound for one E2E suite (docs/features/vm-artifacts.md, "Per-suite timeout").
// A suite that hangs, including one that printed its summary and never exited, is ended with its
// whole process group, and a final failed summary line follows its output, so the run continues
// to the next suite and the artifact export. Exit 124 marks a timeout; otherwise the suite's own
// exit code passes through.
//
//   bun scripts/vm-suite-timeout.ts <seconds> <suite> '<shell command>'
import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { explicitSuites } from "./vm-e2e-suites.js";

const ordinaryLimit = 20 * 60;
const explicitLimit = 3 * 3600;
const ceiling = 4 * 3600;

export function suiteTimeoutSeconds(name: string) {
  const override = process.env.MCU_VM_SUITE_TIMEOUT_SECONDS;
  if (override !== undefined) {
    const value = Number(override);
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
      throw new Error(
        `invalid MCU_VM_SUITE_TIMEOUT_SECONDS: must be 1..${ceiling}`,
      );
    return value;
  }
  return explicitSuites.has(name) ? explicitLimit : ordinaryLimit;
}

/** The guest shell line for one suite; `prefix` holds outer-shell assignments it needs. */
export function boundedSuiteCommand(
  name: string,
  command: string,
  prefix = "",
) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${prefix}bun scripts/vm-suite-timeout.ts ${suiteTimeoutSeconds(name)} ${quote(name)} ${quote(command)}`;
}

// Every live descendant, including ones that left the group; the root is excluded.
export function descendants(root: number) {
  const table = spawnSync("/bin/ps", ["-axo", "pid=,ppid="], {
    encoding: "utf8",
  });
  const children = new Map<number, number[]>();
  for (const line of (table.stdout ?? "").trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid)?.push(pid);
  }
  const found: number[] = [];
  const pending = [...(children.get(root) ?? [])];
  while (pending.length) {
    const pid = pending.pop() as number;
    found.push(pid);
    pending.push(...(children.get(pid) ?? []));
  }
  return found;
}

if (import.meta.main) {
  const [seconds, name, command, ...extra] = process.argv.slice(2);
  const limit = Number(seconds);
  if (
    process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > ceiling ||
    !name ||
    !command ||
    extra.length
  ) {
    console.error(
      "guest-only: bun scripts/vm-suite-timeout.ts <seconds> <suite> '<shell command>'",
    );
    process.exit(64);
  }
  // Its own process group, so a timeout reaches every helper the suite started.
  const child = spawn("/bin/zsh", ["-c", command], {
    detached: true,
    stdio: "inherit",
  });
  const pid = child.pid as number;
  let tree: number[] = [];
  const signal = (value: NodeJS.Signals) => {
    for (const target of [-pid, ...tree])
      try {
        process.kill(target, value);
      } catch {
        /* Already gone. */
      }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    tree = descendants(pid);
    signal("SIGTERM");
    setTimeout(() => signal("SIGKILL"), 5000).unref();
  }, limit * 1000);
  // The host ends a whole run by signalling this tree; pass that on to the suite's group.
  for (const value of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(value, () => {
      tree = descendants(pid);
      signal(value);
    });
  child.on("exit", (code, exitSignal) => {
    clearTimeout(timer);
    if (timedOut) {
      signal("SIGKILL");
      console.log(
        JSON.stringify({
          outcome: "failed",
          failure: `suite_timeout: ${name} did not exit within ${limit}s; its process group was ended`,
          suiteTimeout: { suite: name, seconds: limit },
        }),
      );
      process.exit(124);
    }
    process.exit(
      code ?? 128 + (exitSignal ? (constants.signals[exitSignal] ?? 0) : 0),
    );
  });
}
