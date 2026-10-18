// MacArena's OSWorld port (docs/features/evaluation.md, "OSWorld port"): its tasks are set up and
// graded by upstream's own Python (SetupController, getters, metrics, DesktopEnv.evaluate). This
// module runs eval/osworld/harness.py on the host and answers its guest requests with the episode's
// SSH (guest.exec). The harness is the only place upstream code runs on the host: in a venv that
// holds only the graders' dependencies, with -I, without the runner's environment (no API key), and
// under sandbox-exec, which allows file writes only in the episode's own folder.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { execLocal, type Guest } from "./vm.js";

/** Both live in the checkout that runs the runner and are gitignored: `bun eval/runner.ts
 * setup-osworld` creates them. */
export const macarenaDir = (root: string) =>
  resolve(root, "eval/vendor/MacArena");
export const harnessPython = (root: string) =>
  resolve(root, "eval/.venv-osworld/bin/python");
export const installHint = "bun eval/runner.ts setup-osworld";
/** The MacArena commit the harness, the support list and the docs were checked against. */
export const macarenaCommit = "dcdc7d366da12641578ab90f085d69db91651c58";
const macarenaRepository = "https://github.com/MacPaw/MacArena.git";

/**
 * One-time host setup for the OSWorld port, idempotent: MacArena at the pinned commit in
 * eval/vendor/MacArena and the graders' venv in eval/.venv-osworld (Python 3.11 through uv, only
 * eval/osworld/requirements.txt). Refuses to move an existing clone to another commit.
 */
export async function setupOsworld(root: string, log: (line: string) => void) {
  const run = async (command: string, args: string[], timeoutMs = 600000) => {
    const result = await execLocal(command, args, { cwd: root, timeoutMs });
    if (result.code !== 0)
      throw new Error(
        `${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout).slice(-1500)}`,
      );
    return result.stdout.trim();
  };
  const vendor = macarenaDir(root);
  if (!existsSync(resolve(vendor, ".git"))) {
    log(`cloning MacArena into ${vendor}`);
    await run("git", ["clone", "--depth", "1", macarenaRepository, vendor]);
  }
  let head = await run("git", ["-C", vendor, "rev-parse", "HEAD"]);
  if (head !== macarenaCommit) {
    const status = await run("git", ["-C", vendor, "status", "--porcelain"]);
    if (status)
      throw new Error(
        `${vendor} is at ${head} with local changes; check out ${macarenaCommit} there yourself`,
      );
    log(
      `moving MacArena from ${head.slice(0, 7)} to ${macarenaCommit.slice(0, 7)}`,
    );
    await run("git", [
      "-C",
      vendor,
      "fetch",
      "--depth",
      "1",
      "origin",
      macarenaCommit,
    ]);
    await run("git", ["-C", vendor, "checkout", "--detach", macarenaCommit]);
    head = await run("git", ["-C", vendor, "rev-parse", "HEAD"]);
  }
  log(`MacArena ${head.slice(0, 7)}`);
  if ((await execLocal("uv", ["--version"])).code !== 0)
    throw new Error("uv is not installed (brew install uv)");
  const venv = resolve(root, "eval/.venv-osworld");
  if (!existsSync(harnessPython(root))) {
    log(`creating ${venv}`);
    await run("uv", ["venv", venv, "--python", "3.11", "--quiet"]);
  }
  log("installing eval/osworld/requirements.txt");
  await run("uv", [
    "pip",
    "install",
    "--quiet",
    "--python",
    venv,
    "-r",
    resolve(root, "eval/osworld/requirements.txt"),
  ]);
}

/** Tasks that run through the harness but cannot pass on this image, with the reason (filled from
 * no-agent setup and grading checks; see eval/osworld/unsupported.json). */
export async function unsupportedTasks(
  root: string,
): Promise<Record<string, string>> {
  const path = resolve(root, "eval/osworld/unsupported.json");
  if (!existsSync(path)) return {};
  const listed = JSON.parse(await readFile(path, "utf8")) as {
    tasks: Record<string, string>;
  };
  return listed.tasks;
}

/** File writes only below `directory` (the episode's folder, which also holds TMPDIR). */
function sandboxProfile(directory: string) {
  const path = JSON.stringify(directory);
  return [
    "(version 1)",
    "(allow default)",
    '(deny file-write* (subpath "/"))',
    `(allow file-write* (subpath ${path}) (subpath "/dev"))`,
  ].join("\n");
}

export type HarnessRequest = {
  n: number;
  method: string;
  path: string;
  status?: number;
  sshCode?: number;
  returncode?: number;
  error?: string;
  ms?: number;
};
export type HarnessResult = {
  phase: string;
  ok: boolean;
  score?: number;
  error?: string;
  requests?: HarnessRequest[];
  seconds?: number;
  tasks?: { id: string; file: string; reasons: string[] }[];
};

/**
 * One harness phase. `setup` runs the task's config steps; `evaluate` runs its postconfig and
 * upstream's evaluator. Writes osworld-<phase>.json (the result) and .log (upstream's logging).
 */
export async function runHarness(options: {
  root: string;
  phase: "check" | "setup" | "evaluate";
  directory: string;
  taskFile?: string;
  guest?: Guest;
  agentFailed?: boolean;
  timeoutMs?: number;
}): Promise<HarnessResult> {
  const { root, phase, directory, guest } = options;
  const python = harnessPython(root);
  if (!existsSync(python))
    throw new Error(`no OSWorld-port Python environment: run ${installHint}`);
  const work = resolve(directory, "osworld");
  await mkdir(resolve(work, "tmp"), { recursive: true });
  const macarena = macarenaDir(root);
  const args = [
    "-I",
    "-B",
    resolve(root, "eval/osworld/harness.py"),
    phase,
    "--macarena",
    macarena,
  ];
  if (phase === "check")
    args.push("--tasks", resolve(macarena, "evaluation_examples/osworld"));
  else {
    if (!guest?.address)
      throw new Error(
        "OSWorld-port tasks need the guest's address (upstream's Chrome steps use its port 9222)",
      );
    args.push(
      "--task",
      String(options.taskFile),
      "--cache",
      resolve(work, "cache"),
      "--vm-ip",
      guest.address,
      "--chromium-port",
      String(guest.chromiumPort ?? 9222),
    );
    if (options.agentFailed) args.push("--agent-failed");
  }
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-p", sandboxProfile(work), python, ...args],
    {
      cwd: work,
      // Only what the graders need: never the runner's environment, which holds the API key.
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: process.env.HOME ?? "/",
        LANG: "en_US.UTF-8",
        TMPDIR: resolve(work, "tmp"),
        TLDEXTRACT_CACHE: resolve(work, "tmp/tldextract"),
        MPLCONFIGDIR: resolve(work, "tmp/matplotlib"),
        // Playwright's own debug log in osworld-<phase>.log (e.g. MCU_OSWORLD_DEBUG=pw:api).
        ...(process.env.MCU_OSWORLD_DEBUG
          ? { DEBUG: process.env.MCU_OSWORLD_DEBUG }
          : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  // Upstream's logging, written as it comes so a long setup can be followed.
  const logFile = createWriteStream(resolve(directory, `osworld-${phase}.log`));
  let tail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    logFile.write(chunk);
    tail = (tail + chunk.toString()).slice(-1500);
  });
  const exited = new Promise<number>((done) =>
    child.on("close", (code) => done(code ?? 1)),
  );
  let result: HarnessResult | undefined;
  const timer = setTimeout(
    () => child.kill("SIGKILL"),
    options.timeoutMs ?? 20 * 60000,
  );
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      const message = JSON.parse(line) as {
        type: string;
        command?: string;
        timeoutMs?: number;
        input?: string | null;
      } & HarnessResult;
      if (message.type === "exec") {
        if (!guest) throw new Error("the check phase has no guest");
        const reply = await guest.exec(
          String(message.command),
          message.timeoutMs ?? 150000,
          message.input ?? undefined,
        );
        child.stdin.write(`${JSON.stringify(reply)}\n`);
      } else if (message.type === "result") {
        const { type: _type, ...rest } = message;
        result = rest;
        child.stdin.end();
      }
    }
  } finally {
    clearTimeout(timer);
    if (!result) child.kill("SIGKILL");
    const code = await exited;
    await new Promise((done) => logFile.end(done));
    if (!result)
      result = {
        phase,
        ok: false,
        error: `harness exited ${code} without a result: ${tail}`,
      };
    await writeFile(
      resolve(directory, `osworld-${phase}.json`),
      JSON.stringify(result, null, 2),
    );
  }
  return result;
}
