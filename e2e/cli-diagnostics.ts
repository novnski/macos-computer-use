// `mcu diagnostics` and the installer repair flows, through the real signed CLI:
//   bun e2e/cli-diagnostics.ts   (VM only; needs `bun run build` first)
// - diagnostics: client tokens, typed text and trace labels planted in a temporary HOME must never
//   reach the manifest, which is retained as this suite's safe diagnostics artifact
// - repair: interrupted first install, unreadable journal, foreign CLI link, rollback, uninstall
// Failure inventory: docs/features/rust-cli-doctor.md.
// Writes artifacts/cli-diagnostics-<time>/result.json and the manifest.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { socketPath } from "./socket-dir.js";
import {
  removeStoppedSocket,
  stageTestWorker,
  waitForConsentSettled,
} from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(
  root,
  `artifacts/cli-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
const app = await stageTestWorker(root);
const home = realpathSync(await mkdtemp(resolve(tmpdir(), "mcu-diagnostics-")));
const healthySocket = socketPath("g.sock");
const unusedSocket = socketPath("y.sock");
const started = Date.now();
const checks: { check: string; passed: boolean; detail?: unknown }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}
const testWorkerEnv = Object.fromEntries(
  [
    "MACOS_COMPUTER_USE_E2E_TEST_GRANTS",
    "MACOS_COMPUTER_USE_E2E_VM",
    "MACOS_COMPUTER_USE_ACTIVITY_DIR",
  ].flatMap((key) =>
    process.env[key] ? [[key, process.env[key] as string]] : [],
  ),
);
/** A real CLI process in the private HOME; an error reply has no `data`. */
async function command(args: string[], env: Record<string, string>) {
  const selected = productLaunch(root, "cli", {
    PATH: process.env.PATH ?? "",
    HOME: home,
    MACOS_COMPUTER_USE_GATEWAY_DIR: resolve(home, "gateway"),
    ...testWorkerEnv,
    ...env,
  });
  const child = Bun.spawn(
    [selected.command, ...selected.args, ...args, "--json"],
    { cwd: root, env: selected.env, stdout: "pipe", stderr: "pipe" },
  );
  const [out] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exit = await child.exited;
  let json: {
    // biome-ignore lint/suspicious/noExplicitAny: each command has its own reply shape
    data?: any;
    error?: { code?: string };
  } = {};
  try {
    json = JSON.parse(out);
  } catch {}
  return { exit, json, data: json.data, code: json.error?.code };
}
/**
 * The three installer refusals, run by the native phase in its own empty private HOME: one
 * `{ exit, code }` per command. A phase that fails or publishes nothing yields no record, so
 * every check that reads one fails.
 */
function nativeRefusals(product: string) {
  const phase = Bun.spawnSync(
    [resolve(root, "dist/mcu-dev"), "e2e", "cli-install-refusals"],
    {
      cwd: root,
      env: {
        ...process.env,
        MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH:
          process.env.MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH ?? product,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const directory = /^cli-install-refusals (?:passed|failed): (.+)$/m.exec(
    phase.stdout.toString(),
  )?.[1];
  let records: { command?: string; exit?: number; code?: string }[] = [];
  try {
    if (phase.exitCode === 0 && directory)
      records = JSON.parse(
        readFileSync(resolve(directory, "result.json"), "utf8"),
      ).checks;
  } catch {}
  return (name: string) =>
    records.find((record) => record.command === name) ?? {};
}
type Row = {
  id: string;
  status: string;
  summary: string;
  detail?: Record<string, unknown>;
};
async function doctorReport(env: Record<string, string>) {
  const run = await command(["doctor", "--passive", "--no-launch"], env);
  return { report: run.data as { checks: Row[] } };
}
const find = (report: { checks: Row[] }, id: string): Row =>
  report.checks.find((row) => row.id === id) ?? {
    id,
    status: "missing",
    summary: `Required doctor check absent: ${id}`,
  };

try {
  // Doctor launches the staged worker, so the first manifest reads a reachable one.
  const launched = await command(["doctor"], {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: healthySocket,
  });
  check(
    "setup: doctor launched the worker the manifest will read",
    find(launched.data, "worker").status === "ok",
    find(launched.data, "worker"),
  );

  // ------------------------------------------------------------- safe diagnostics artifact
  // Every secret-shaped input a report could copy, planted where doctor and telemetry read.
  const canary = "CANARY-7f3a9c";
  await writeFile(
    resolve(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        "macos-computer-use": {
          command: "/bin/true",
          env: { API_TOKEN: `${canary}-client-token` },
        },
      },
    }),
  );
  await mkdir(resolve(home, ".codex"), { recursive: true });
  await writeFile(
    resolve(home, ".codex/config.toml"),
    `[mcp_servers.other]\ncommand = "/bin/true"\nenv = { TOKEN = "${canary}-codex" }\n`,
  );
  const tracePath = resolve(home, `trace-${canary}.jsonl`);
  const traceRecord = (event: string, level: string) =>
    `${JSON.stringify({
      schemaVersion: 2,
      level,
      event,
      component: `${canary}-component`,
      fields: { typed: `${canary}-typed-text`, path: `${home}/Documents` },
    })}\n`;
  // Telemetry writes its logs 0600, and the summary refuses anything looser.
  await writeFile(tracePath, traceRecord("process_panic", "error"), {
    mode: 0o600,
  });
  await writeFile(`${tracePath}.1`, traceRecord("span_end", "info"), {
    mode: 0o600,
  });
  const artifactPath = resolve(directory, `diagnostics-${canary}.json`);
  const diagnosticsEnv = {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: healthySocket,
    MACOS_COMPUTER_USE_TRACE_FILE: tracePath,
  };
  const written = await command(
    ["diagnostics", "--out", artifactPath],
    diagnosticsEnv,
  );
  const artifact = existsSync(artifactPath)
    ? readFileSync(artifactPath, "utf8")
    : "";
  check(
    "diagnostics: exit 0, reports its path, size and SHA-256",
    written.exit === 0 &&
      written.data?.path === artifactPath &&
      written.data?.bytes === Buffer.byteLength(artifact) &&
      written.data?.sha256 ===
        createHash("sha256").update(artifact).digest("hex"),
    written.data,
  );
  check(
    "diagnostics: the artifact is private to this user",
    existsSync(artifactPath) && (statSync(artifactPath).mode & 0o777) === 0o600,
  );
  const manifest = JSON.parse(artifact || "{}");
  const leaks = [canary, home, root, app, "/Users/", "/private/", "/Volumes/"]
    .concat(process.env.USER ?? [])
    .filter((secret) => secret.length > 2 && artifact.includes(secret));
  check(
    "diagnostics: no planted secret, typed text, trace label, home, checkout or app path",
    leaks.length === 0 && artifact.length > 0,
    leaks,
  );
  const unsafeStrings: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) unsafeStrings.push(value);
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object")
      Object.values(value).forEach(walk);
  };
  walk(manifest);
  check(
    "diagnostics: every string value is a path-free label",
    unsafeStrings.length === 0,
    unsafeStrings,
  );
  const scanned = manifest.telemetry?.files ?? [];
  check(
    "diagnostics: the trace and its rotation are summarized as numbers only",
    scanned.length === 2 &&
      scanned[0].records === 1 &&
      scanned[0].panics === 1 &&
      scanned[0].errorRecords === 1 &&
      scanned[1].records === 1,
    manifest.telemetry,
  );
  const rowIds = (manifest.doctor?.checks ?? []).map(
    (row: { id: string }) => row.id,
  );
  check(
    "diagnostics: doctor verdict, client count and the worker's identity are present",
    typeof manifest.doctor?.status === "string" &&
      ["runtime", "installation", "app", "signature", "worker"].every((id) =>
        rowIds.includes(id),
      ) &&
      manifest.counts?.clientsRegistered === 1 &&
      manifest.architecture ===
        (process.arch === "arm64" ? "aarch64" : process.arch) &&
      /^[0-9a-f]{64}$/.test(manifest.buildId ?? ""),
    { doctor: manifest.doctor, counts: manifest.counts },
  );
  const screenRow = (manifest.doctor?.checks ?? []).find(
    (row: { id: string }) => row.id === "screen_recording",
  );
  check(
    "diagnostics: passive by itself, so no capture ran for it",
    screenRow?.captureAttempted === false || screenRow?.stored === false,
    screenRow,
  );
  const again = await command(
    ["diagnostics", "--out", artifactPath],
    diagnosticsEnv,
  );
  check(
    "diagnostics: refuses an existing --out and leaves it unchanged",
    again.exit === 1 &&
      again.code === "output_exists" &&
      readFileSync(artifactPath, "utf8") === artifact,
    again.code,
  );
  const unreachableDiagnostics = await command(["diagnostics"], {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: unusedSocket,
  });
  check(
    "diagnostics: an unreachable worker still yields a report and launches nothing",
    unreachableDiagnostics.exit === 0 &&
      unreachableDiagnostics.data?.doctor?.status === "unreachable" &&
      !existsSync(unusedSocket) &&
      !existsSync(`${unusedSocket}.engine`),
    unreachableDiagnostics.data?.doctor,
  );

  // ------------------------------------------------------------- installer repair flows
  // Real commands against a private HOME and a socket nothing listens on, so no worker is touched.
  const installEnv = {
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_SOCKET_PATH: unusedSocket,
  };
  const applications = resolve(home, "Applications");
  const installed = resolve(applications, "macOS Computer Use Worker.app");
  const journal = resolve(applications, ".macos-computer-use-install.json");
  const rollbackCopy = resolve(
    applications,
    ".macos-computer-use-rollback.app",
  );
  // These three run in the native phase. Each keeps its own row and predicate here.
  const refused = nativeRefusals(app);
  const noRollback = refused("rollback");
  check(
    "repair: rollback with no predecessor names that, not a raw I/O error",
    noRollback.exit === 1 && noRollback.code === "rollback_unavailable",
    noRollback.code,
  );
  const noInstall = refused("uninstall");
  check(
    "repair: uninstall with nothing installed says so",
    noInstall.exit === 1 && noInstall.code === "not_installed",
    noInstall.code,
  );
  const noSource = refused("install");
  check(
    "repair: a missing install source says so",
    noSource.exit === 1 && noSource.code === "install_source_missing",
    noSource.code,
  );
  // A first install that died after its journal: no destination and no predecessor.
  const stageName = `.macos-computer-use-stage-${randomUUID()}.app`;
  const stage = resolve(applications, stageName);
  execFileSync("/usr/bin/ditto", [app, stage]);
  await writeFile(
    journal,
    JSON.stringify({
      destination: installed,
      stage: stageName,
      retired: `.macos-computer-use-retired-${randomUUID()}.app`,
    }),
    { mode: 0o600 },
  );
  const interrupted = await doctorReport(installEnv);
  const interruptedRow = find(interrupted.report, "installation");
  check(
    "repair: doctor names an interrupted first install and points at repair",
    interruptedRow.status === "warn" &&
      interruptedRow.detail?.pendingRecovery === true &&
      /mcu repair/.test(interruptedRow.summary),
    interruptedRow,
  );
  const recovered = await command(["repair", app], installEnv);
  check(
    "repair: recovers the interrupted first install and installs",
    recovered.exit === 0 &&
      existsSync(installed) &&
      !existsSync(stage) &&
      !existsSync(journal) &&
      readlinkSync(resolve(home, ".local/bin/mcu")) ===
        resolve(installed, "Contents/MacOS/mcu"),
    recovered.json,
  );
  const repairedDoctor = await doctorReport(installEnv);
  const repairedRow = find(repairedDoctor.report, "installation");
  check(
    "repair: doctor is clear afterwards",
    repairedRow.status === "info" &&
      repairedRow.detail?.installed === true &&
      repairedRow.detail?.cliLink === "installed",
    repairedRow,
  );
  // A journal this version can't read must stop everything and change nothing.
  await writeFile(journal, "{not json", { mode: 0o600 });
  const corrupt = await command(["repair", app], installEnv);
  check(
    "repair: an unreadable journal refuses and is left for inspection",
    corrupt.exit === 1 &&
      corrupt.code === "install_recovery_required" &&
      existsSync(journal) &&
      existsSync(installed),
    corrupt.code,
  );
  await rm(journal);
  // A foreign CLI link is never overwritten; the bundle swap is reported as done.
  const linkPath = resolve(home, ".local/bin/mcu");
  await rm(linkPath);
  await writeFile(linkPath, "another tool\n");
  const foreign = await command(["repair", app], installEnv);
  check(
    "repair: a foreign ~/.local/bin/mcu is left alone and reported",
    foreign.exit === 1 &&
      foreign.code === "unrelated_cli" &&
      readFileSync(linkPath, "utf8") === "another tool\n" &&
      existsSync(installed) &&
      existsSync(rollbackCopy),
    foreign.code,
  );
  const foreignDoctor = await doctorReport(installEnv);
  check(
    "repair: another tool's CLI link is not degraded",
    find(foreignDoctor.report, "installation").status === "info" &&
      find(foreignDoctor.report, "installation").detail?.cliLink === "foreign",
    find(foreignDoctor.report, "installation"),
  );
  await rm(linkPath);
  const rolledBack = await command(["rollback"], installEnv);
  const removed = await command(["uninstall"], installEnv);
  check(
    "repair: rollback then uninstall complete and remove only this product's files",
    rolledBack.exit === 0 &&
      removed.exit === 0 &&
      !existsSync(installed) &&
      !existsSync(rollbackCopy) &&
      !existsSync(linkPath) &&
      existsSync(resolve(home, ".claude.json")),
    { rollback: rolledBack.json, uninstall: removed.json },
  );
} finally {
  await waitForConsentSettled(() =>
    queryWorker("permissions", healthySocket),
  ).catch(() => {});
  await queryWorker("shutdown_if_idle", healthySocket).catch(() => {});
  await removeStoppedSocket(healthySocket, () =>
    queryWorker("permissions", healthySocket),
  ).catch(() => {});
  await rm(home, { recursive: true, force: true });
}

const failed = checks.filter((item) => !item.passed);
await writeFile(
  resolve(directory, "result.json"),
  `${JSON.stringify(
    {
      suite: "cli-diagnostics",
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      passed: checks.length - failed.length,
      failed: failed.length,
      checks,
    },
    null,
    2,
  )}\n`,
);
console.error(
  `${checks.length - failed.length}/${checks.length} passed · ${directory}/result.json`,
);
if (failed.length) process.exitCode = 1;
