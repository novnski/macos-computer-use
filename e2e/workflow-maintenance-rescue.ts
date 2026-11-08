// In-guest evidence for `bun run vm rescue-artifacts` and the per-suite timeout, in the
// workflow-maintenance style: the real CLI and scripts run against a sandbox, with a stub `tart`
// whose `exec` runs the guest command locally. Failure contract: docs/features/vm-artifacts.md,
// "Rescuing an interrupted session".
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { boundedSuiteCommand } from "../scripts/vm-suite-timeout.js";

type Record_ = { args: string[]; exit: number; output: string };
const vm = "mcu-macos-27";

// Runs the guest half locally: the shared exchange path maps to the sandbox host's out folder,
// and the command gets a clean environment, as `tart exec` gives a guest command.
const stub = (bun: string) => `#!${bun}
const { appendFileSync, chmodSync, readFileSync, writeFileSync, readdirSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_TART_LOG, JSON.stringify(args) + "\\n");
const state = () => readFileSync(process.env.STUB_TART_STATE, "utf8").trim();
if (args[0] === "list") {
  console.log(JSON.stringify([{ Name: "${vm}", State: state() }]));
} else if (args[0] === "run") {
  writeFileSync(process.env.STUB_TART_STATE, "running");
} else if (args[0] === "stop") {
  writeFileSync(process.env.STUB_TART_STATE, "stopped");
} else if (args[0] === "exec" && args[1] === "${vm}" && args[2] === "/bin/zsh" && args[3] === "-lc") {
  if (state() !== "running") process.exit(1);
  const script = args[4].replaceAll("/Volumes/My Shared Files/out", process.env.STUB_OUT);
  const result = spawnSync("/bin/zsh", ["-lc", script], {
    env: { HOME: process.env.STUB_GUEST_HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    encoding: "utf8",
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status === 0 && process.env.STUB_CORRUPT_EXPORT === "1" && script.includes("vm-artifacts.ts export")) {
    const store = process.env.STUB_OUT + "/_artifact-objects";
    const prefix = readdirSync(store).sort()[0];
    const blob = readdirSync(store + "/" + prefix).sort()[0];
    // Exported objects are read-only; this fault injection stands in for later corruption.
    chmodSync(store + "/" + prefix + "/" + blob, 0o644);
    appendFileSync(store + "/" + prefix + "/" + blob, "corrupt");
  }
  process.exit(result.status ?? 1);
} else {
  process.exit(99);
}
`;

export async function verifyRescueAndTimeout(
  project: string,
  sandbox: string,
  results: Record_[],
) {
  const bin = resolve(sandbox, "rescue-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(resolve(bin, "tart"), stub(process.execPath));
  await chmod(resolve(bin, "tart"), 0o755);
  async function run(
    args: string[],
    env: Record<string, string> = {},
    timeout = 120_000,
  ) {
    const child = Bun.spawn(args, {
      cwd: project,
      env: { ...process.env, MCU_VM_LEASE: "", ...env },
      stdout: "pipe",
      stderr: "pipe",
      timeout,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    results.push({ args, exit, output: stdout + stderr });
    return { exit, stdout, output: stdout + stderr };
  }

  // Per-suite timeout. A suite that printed a passing summary and then hung, with a child of
  // its own, is ended with its whole group and reported as failed.
  const timeoutTool = resolve(project, "scripts/vm-suite-timeout.ts");
  const pids = resolve(sandbox, "hung-pids.txt");
  const started = Date.now();
  const hung = await run([
    process.execPath,
    timeoutTool,
    "2",
    "hung-suite",
    `echo $$ > '${pids}'; /bin/sleep 600 & echo $! >> '${pids}'; echo '{"outcome":"passed"}'; wait`,
  ]);
  assert.equal(hung.exit, 124, hung.output);
  assert.ok(
    Date.now() - started < 15_000,
    "the timeout ended the suite promptly",
  );
  const last = JSON.parse(hung.stdout.trim().split("\n").at(-1) ?? "null");
  assert.equal(last.outcome, "failed");
  assert.match(last.failure, /suite_timeout: hung-suite/);
  for (const pid of (await readFile(pids, "utf8"))
    .trim()
    .split("\n")
    .map(Number)) {
    let alive = true;
    for (let attempt = 0; attempt < 30 && alive; attempt += 1) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(200);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `suite process ${pid} survived its timeout`);
  }
  const passing = await run([
    process.execPath,
    timeoutTool,
    "60",
    "exit-three",
    "exit 3",
  ]);
  assert.equal(passing.exit, 3, "the suite's own exit code passes through");
  assert.doesNotMatch(passing.output, /suite_timeout/);
  const usage = await run([process.execPath, timeoutTool, "0", "bad", "true"]);
  assert.equal(usage.exit, 64);
  assert.match(
    boundedSuiteCommand("native", "bun run e2e"),
    /^bun scripts\/vm-suite-timeout\.ts 1200 'native' 'bun run e2e'$/,
  );
  assert.match(boundedSuiteCommand("rust-capture-perf", "x"), / 10800 /);
  assert.match(
    boundedSuiteCommand("q", "echo 'it''s'", 'A="$b" '),
    /^A="\$b" bun scripts\/vm-suite-timeout\.ts 1200 'q' 'echo '\\''it'\\'''\\''s'\\'''$/,
  );

  // Rescue. Each scenario gets its own host and guest home, so no evidence is shared.
  let scenario = 0;
  async function lab(files: Record<string, string>, pending: boolean) {
    scenario += 1;
    const base = resolve(sandbox, `rescue-${scenario}`);
    const host = resolve(base, "host");
    const guest = resolve(base, "guest");
    const repo = resolve(guest, "macos-computer-use");
    const artifacts = resolve(repo, "artifacts");
    const out = resolve(host, "Library/Caches/mcu-vm", vm, "out");
    await mkdir(artifacts, { recursive: true });
    await mkdir(resolve(guest, "vm-tools/bun"), { recursive: true });
    await mkdir(out, { recursive: true });
    await symlink(resolve(project, "scripts"), resolve(repo, "scripts"));
    await symlink(process.execPath, resolve(guest, "vm-tools/bun/bun"));
    for (const [path, text] of Object.entries(files)) {
      await mkdir(resolve(artifacts, path, ".."), { recursive: true });
      await writeFile(resolve(artifacts, path), text);
    }
    if (pending) await writeFile(resolve(artifacts, ".vm-export-pending"), "");
    const state = resolve(base, "tart-state");
    const log = resolve(base, "tart-log.jsonl");
    await writeFile(state, "stopped");
    await writeFile(log, "");
    const env = {
      HOME: host,
      PATH: `${bin}:${process.env.PATH}`,
      STUB_TART_STATE: state,
      STUB_TART_LOG: log,
      STUB_OUT: out,
      STUB_GUEST_HOME: guest,
    };
    const calls = async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    const report = async () => {
      const sessions = resolve(host, "Library/Caches/mcu-vm/sessions");
      const [stamp] = await readdir(sessions);
      return JSON.parse(
        await readFile(resolve(sessions, stamp, "result.json"), "utf8"),
      ) as Record<string, unknown>;
    };
    const rescue = (extra: Record<string, string> = {}) =>
      run(
        [
          process.execPath,
          resolve(project, "scripts/vm.ts"),
          "rescue-artifacts",
          "27",
        ],
        {
          ...env,
          ...extra,
        },
      );
    return {
      host,
      out,
      artifacts,
      marker: resolve(artifacts, ".vm-export-pending"),
      state,
      calls,
      report,
      rescue,
    };
  }
  const managed = (calls: string[][]) =>
    calls.filter((call) => call[0] !== "list").map((call) => call[0]);
  const evidence = { "a.log": "first\n", "nested/b.json": '{"b":2}\n' };

  // 1. A live owner holds the lease: refuse before any guest or VM command.
  {
    const l = await lab(evidence, true);
    const lock = resolve(l.host, "Library/Caches/mcu-vm/workflow.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(
      resolve(lock, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        token: "another-owner",
        label: "live owner",
        startedAt: "",
      }),
    );
    const refused = await l.rescue();
    assert.notEqual(refused.exit, 0);
    assert.match(refused.output, /VM workflow is owned by PID/);
    assert.deepEqual(managed(await l.calls()), []);
    assert.ok(existsSync(l.marker), "the marker is untouched");
  }

  // 2. A dead owner's stale lease is never stolen.
  {
    const l = await lab(evidence, true);
    const dead = Bun.spawn(["/usr/bin/true"]);
    await dead.exited;
    const lock = resolve(l.host, "Library/Caches/mcu-vm/workflow.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(
      resolve(lock, "owner.json"),
      JSON.stringify({
        pid: dead.pid,
        token: "dead-owner",
        label: "crashed owner",
        startedAt: "",
      }),
    );
    const refused = await l.rescue();
    assert.notEqual(refused.exit, 0);
    assert.match(refused.output, /bun run vm recover/);
    assert.deepEqual(managed(await l.calls()), []);
    assert.ok(existsSync(l.marker));
  }

  // 3. A running guest may still be writing: refuse, and never stop a guest it did not start.
  {
    const l = await lab(evidence, true);
    await writeFile(l.state, "running");
    const refused = await l.rescue();
    assert.equal(refused.exit, 1, refused.output);
    assert.match(String((await l.report()).failure), /already running/);
    assert.deepEqual(managed(await l.calls()), []);
    assert.equal((await readFile(l.state, "utf8")).trim(), "running");
    assert.ok(existsSync(l.marker));
  }

  // 4. A failed export keeps the marker, and the VM it booted is stopped.
  {
    const l = await lab(evidence, true);
    const failed = await l.rescue({ MCU_ARTIFACT_RUN_MAX_BYTES: "1" });
    assert.equal(failed.exit, 1, failed.output);
    const report = await l.report();
    assert.equal(report.outcome, "failed");
    assert.equal(report.markerRetained, true);
    assert.ok(existsSync(l.marker), "a failed export never clears the marker");
    assert.equal((await readFile(l.state, "utf8")).trim(), "stopped");
    assert.deepEqual(managed(await l.calls()).slice(-1), ["stop"]);
  }

  // 5. A corrupt object fails host verification: no acknowledgement, marker kept, VM stopped.
  {
    const l = await lab(evidence, true);
    const failed = await l.rescue({ STUB_CORRUPT_EXPORT: "1" });
    assert.equal(failed.exit, 1, failed.output);
    const report = await l.report();
    assert.match(String(report.failure), /corrupt artifact object/);
    assert.ok(
      existsSync(l.marker),
      "an unverified export never clears the marker",
    );
    assert.ok(
      !(await l.calls()).some((call) => call.join(" ").includes("acknowledge")),
      "acknowledgement never ran",
    );
    assert.equal((await readFile(l.state, "utf8")).trim(), "stopped");
  }

  // 6. A pending marker with evidence: export, verify, acknowledge, marker gone, VM stopped.
  {
    const l = await lab(evidence, true);
    const rescued = await l.rescue();
    assert.equal(rescued.exit, 0, rescued.output);
    const report = await l.report();
    assert.equal(report.outcome, "passed");
    assert.equal(report.markerBefore, "pending");
    assert.equal(report.markerAfter, "clear");
    assert.equal(existsSync(l.marker), false);
    const run = String(report.export);
    assert.match(run, /\/rescue-[0-9T-]+Z$/);
    assert.ok(existsSync(resolve(run, "artifacts-verified.json")));
    const manifest = JSON.parse(
      await readFile(resolve(run, "artifacts.json"), "utf8"),
    ) as {
      entries: { path: string; sha256?: string }[];
    };
    for (const [path, text] of Object.entries(evidence))
      assert.equal(
        manifest.entries.find((entry) => entry.path === path)?.sha256,
        createHash("sha256").update(text).digest("hex"),
        `${path} was exported with its exact bytes`,
      );
    assert.ok(
      existsSync(resolve(l.artifacts, "a.log")),
      "rescue deletes no evidence",
    );
    const calls = await l.calls();
    const kinds = managed(calls);
    // `tart run` is spawned detached, so a readiness probe can be logged before it.
    assert.equal(
      kinds.filter((kind) => kind === "run").length,
      1,
      "it booted the guest once",
    );
    assert.equal(kinds.at(-1), "stop", "and stopped it last");
    assert.equal(kinds.filter((kind) => kind === "stop").length, 1);
    const scripts = calls.map((call) => call.join(" "));
    const exported = scripts.findIndex((text) =>
      text.includes("vm-artifacts.ts export"),
    );
    const acknowledged = scripts.findIndex((text) =>
      text.includes("vm-artifacts.ts acknowledge"),
    );
    assert.ok(
      exported > 0 && acknowledged > exported,
      "export precedes acknowledgement",
    );
    assert.ok(
      !scripts.some((text) => /rsync|stageTestWorker|rm -rf/.test(text)),
      "rescue syncs, refreshes and deletes nothing in the guest",
    );
    assert.equal((await readFile(l.state, "utf8")).trim(), "stopped");
  }

  // 7. Nothing pending: nothing exported, nothing changed, VM stopped.
  {
    const l = await lab(evidence, false);
    const idle = await l.rescue();
    assert.equal(idle.exit, 0, idle.output);
    assert.equal((await l.report()).outcome, "nothing_pending");
    assert.deepEqual(
      (await readdir(l.out)).filter((name) => name.startsWith("rescue-")),
      [],
    );
    assert.equal((await readFile(l.state, "utf8")).trim(), "stopped");
  }
  await appendFile(resolve(sandbox, "rescue-done"), "7 scenarios\n");
}
