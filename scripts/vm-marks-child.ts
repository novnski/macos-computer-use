import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { constants } from "node:os";
import { resolve } from "node:path";

function descendants(pid: number): number[] {
  return JSON.parse(
    execFileSync(
      resolve(import.meta.dir, "../dist/mcu-dev"),
      ["suite-descendants", String(pid)],
      { encoding: "utf8" },
    ),
  );
}

export function verifiedExecutable(
  pid: number,
  executable: string,
  statePath?: string,
) {
  try {
    const command = execFileSync(
      "/bin/ps",
      ["-ww", "-p", String(pid), "-o", "command="],
      { encoding: "utf8" },
    ).trim();
    return (
      (command === executable || command.startsWith(`${executable} `)) &&
      (!statePath ||
        command.endsWith(` ${statePath}`) ||
        command.includes(` ${statePath} `))
    );
  } catch {
    return false;
  }
}

// Same bounded process-group convention as vm-suite-timeout, with the parent keeping control
// until the interrupted group has been stopped and native foreground restoration can begin.
export function startMarksChild(
  root: string,
  command: string,
  seconds: number,
) {
  const child = spawn("/bin/zsh", ["-c", command], {
    cwd: root,
    detached: true,
    stdio: "inherit",
  });
  let timedOut = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let tree: number[] = [];
  const killTree = (signal: NodeJS.Signals) => {
    for (const pid of tree) {
      try {
        process.kill(pid, signal);
      } catch {
        /* Already exited. */
      }
    }
  };
  let stopDeadline = Number.POSITIVE_INFINITY;
  const stop = (signal: NodeJS.Signals, grace: number) => {
    if (!child.pid) return;
    const deadline = performance.now() + grace;
    if (deadline >= stopDeadline) return;
    if (!tree.length) {
      tree = [-child.pid, ...descendants(child.pid)];
      killTree(signal);
    }
    stopDeadline = deadline;
    if (escalation) clearTimeout(escalation);
    escalation = setTimeout(() => killTree("SIGKILL"), grace);
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    stop("SIGTERM", 5000);
  }, seconds * 1000);
  const result = new Promise<number>((done, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      done(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)),
    );
  })
    .then((code) => ({
      code: timedOut ? 124 : code,
      timedOut,
      failure: undefined as string | undefined,
    }))
    .catch((error) => ({ code: 1, timedOut, failure: String(error) }))
    .finally(() => {
      clearTimeout(timeout);
      if (escalation) clearTimeout(escalation);
      if (tree.length) killTree("SIGKILL");
    });
  return {
    pid: child.pid,
    result,
    interrupt: (signal: NodeJS.Signals) => stop(signal, 250),
  };
}

export async function snapshotMarksChild(root: string) {
  const directory = resolve(root, "artifacts");
  const [entries, processList] = await Promise.all([
    readdir(directory).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }),
    Promise.resolve(
      execFileSync("/bin/ps", ["-axo", "pid="], { encoding: "utf8" }),
    ),
  ]);
  return {
    directory,
    entries: new Set(entries),
    pids: new Set(processList.trim().split(/\s+/).map(Number)),
  };
}

// A forcibly stopped test can leave a LaunchServices fixture outside its process group.
// Only retire a new process named by this run's new fixture receipt and exact executable/arg.
export async function retireMarksChildFixtures(
  root: string,
  name: string,
  baseline: Awaited<ReturnType<typeof snapshotMarksChild>>,
) {
  const pattern =
    name === "marks-electron"
      ? /^marks-electron-\d+$/
      : /^marks-\d{4}-\d{2}-\d{2}T[\d-]+Z$/;
  const runs = (
    await readdir(baseline.directory).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    })
  ).filter((entry) => !baseline.entries.has(entry) && pattern.test(entry));
  assert.ok(
    runs.length <= 1,
    "one bounded marks child must own at most one new artifact directory",
  );
  const owned: { pid: number; executable: string; statePath: string }[] = [];
  const fixturePaths = [
    [
      "board.json",
      "macOS Computer Use Marks Fixture.app/Contents/MacOS/marks-fixture",
    ],
    [
      "popup.json",
      "macOS Computer Use Marks Popup.app/Contents/MacOS/marks-fixture",
    ],
    [
      "cover.json",
      "macOS Computer Use Marks Popup.app/Contents/MacOS/marks-fixture",
    ],
    [
      "electron.json",
      "macOS Computer Use Electron Fixture.app/Contents/MacOS/Electron",
    ],
    [
      "appkit/fixture-state.json",
      "macOS Computer Use Fixture.app/Contents/MacOS/macos-computer-use-fixture",
    ],
  ];
  for (const run of runs) {
    for (const [state, relativeExecutable] of fixturePaths) {
      const statePath = resolve(baseline.directory, run, state);
      const payload = await readFile(statePath, "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      });
      if (!payload) continue;
      const { pid } = JSON.parse(payload) as { pid?: number };
      const executable = resolve(root, "build", relativeExecutable);
      if (
        typeof pid === "number" &&
        Number.isSafeInteger(pid) &&
        pid > 1 &&
        !baseline.pids.has(pid) &&
        verifiedExecutable(pid, executable, statePath)
      ) {
        owned.push({ pid, executable, statePath });
      }
    }
  }
  const live = (item: (typeof owned)[number]) =>
    verifiedExecutable(item.pid, item.executable, item.statePath);
  const signal = (value: NodeJS.Signals) => {
    for (const item of owned.filter(live)) {
      try {
        process.kill(item.pid, value);
      } catch {
        /* Exited between identity check and signal. */
      }
    }
  };
  if (owned.length) {
    signal("SIGTERM");
    await Bun.sleep(300);
    signal("SIGKILL");
    await Bun.sleep(100);
  }
  return { owned, remaining: owned.filter(live) };
}
