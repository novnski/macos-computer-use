// VM E2E only: validate that private unmatched-row metadata is bounded and fixture-gated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { waitForSettledTree } from "./rust-capture-readiness.js";
import { signForTests } from "./sign.js";

type State = {
  pid: number;
  groupArmed: boolean;
  groupSwitches: number;
  clicks: number;
};
type Row = { role?: string; [key: string]: unknown };
type Metadata = {
  lost?: Row[];
  gained?: Row[];
  lostTotal?: number;
  gainedTotal?: number;
  lostSecureOmitted?: number;
  gainedSecureOmitted?: number;
  rowLimit?: number;
};
type Context = {
  root: string;
  artifact: string;
  binary: string;
  client: Client;
  fixturePid: number;
  fixtureStatePath: string;
};

async function readState(file: string): Promise<State> {
  return JSON.parse(await readFile(file, "utf8")) as State;
}
async function waitFor(
  file: string,
  predicate: (value: State) => boolean,
  label: string,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const current = await readState(file);
    if (predicate(current)) return current;
    await Bun.sleep(30);
  }
  throw new Error(`fixture diagnostic timed out: ${label}`);
}
// The engine's scan refusal carries a fixed stage, AX code and counts. Nothing from the app.
function scanRefusalReason(message: string) {
  return (
    message.match(
      /secure-field scan could not complete \(([\w ;=.,:-]{1,300})\)/,
    )?.[1] ?? null
  );
}
function refusal(result: Awaited<ReturnType<Client["callTool"]>>) {
  const error = (
    result.structuredContent as
      | { error?: { code?: string; message?: string } }
      | undefined
  )?.error;
  return {
    code: error?.code ?? null,
    reason: scanRefusalReason(error?.message ?? ""),
    images: result.content.filter((item) => item.type === "image").length,
  };
}
// The main fixture reaches its probe after a stable pair. The fixture launched here must meet
// the same precondition, so the armed read tests the group swap and not window start-up. The
// first attempt is deliberately unsettled and recorded with its reason. A refusal must carry
// no pixels. The armed assertions in runProbe are unchanged.
async function requireStablePair(
  client: Client,
  pid: number,
  record: Record<string, unknown>,
) {
  const attempts: ReturnType<typeof refusal>[] = [];
  record.stablePairAttempts = attempts;
  const initial = await client.callTool(
    { name: "macos_observe", arguments: { app: String(pid), format: "json" } },
    { timeout: 30_000 },
  );
  assert.notEqual(
    initial.isError,
    true,
    "the just-launched fixture could not be observed",
  );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await client.callTool(
      {
        name: "macos_observe",
        arguments: {
          app: String(pid),
          includeScreenshot: true,
          format: "json",
        },
      },
      { timeout: 60_000 },
    );
    const outcome = refusal(result);
    attempts.push(outcome);
    if (result.isError !== true) {
      assert.equal(outcome.images, 1, "a stable pair must return one image");
      return;
    }
    assert.equal(outcome.images, 0, "a refused pair returned pixels");
    await waitForSettledTree(client, { app: String(pid) });
  }
  throw new Error(
    `the fixture never produced a stable pair: ${JSON.stringify(attempts)}`,
  );
}
async function runProbe(
  client: Client,
  file: string,
  pid: number,
  enabled: boolean,
  record: Record<string, unknown>,
) {
  const initial = await client.callTool(
    { name: "macos_observe", arguments: { app: String(pid), format: "json" } },
    { timeout: 30_000 },
  );
  assert.notEqual(
    initial.isError,
    true,
    "fixture observation failed before arming",
  );
  await writeFile(`${file}.cmd.tmp`, "arm-group");
  await rename(`${file}.cmd.tmp`, `${file}.cmd`);
  const armed = await waitFor(
    file,
    (value) => value.groupArmed && value.groupSwitches === 0,
    "arm group",
  );
  const result = await client.callTool(
    {
      name: "macos_screenshot",
      arguments: { app: String(pid) },
    },
    { timeout: 60_000 },
  );
  const after = await readState(file);
  await writeFile(`${file}.cmd.tmp`, "disarm-group");
  await rename(`${file}.cmd.tmp`, `${file}.cmd`);
  await waitFor(file, (value) => !value.groupArmed, "disarm group");
  const error = (
    result.structuredContent as
      | { error?: { code?: string; message?: string } }
      | undefined
  )?.error;
  const message = error?.message ?? "";
  const summary = (state: State) => ({
    pid: state.pid,
    groupArmed: state.groupArmed,
    groupSwitches: state.groupSwitches,
    clicks: state.clicks,
  });
  record.armed = summary(armed);
  record.after = summary(after);
  record.expectedErrorCode = error?.code === "observation_changed";
  record.errorCode = error?.code ?? null;
  record.scanRefusalReason = scanRefusalReason(message);
  record.images = result.content.filter((item) => item.type === "image").length;
  assert.equal(
    after.groupArmed,
    true,
    "group mutation stays armed through retries",
  );
  assert.ok(
    after.groupSwitches >= 2,
    "real AX getters kept replacing the fixture group during pairing",
  );
  assert.equal(
    after.clicks,
    armed.clicks,
    "diagnostic reads must not dispatch input",
  );
  assert.equal(result.isError, true);
  assert.equal(
    error?.code,
    "observation_changed",
    `armed pair refused with ${error?.code} (${record.scanRefusalReason})`,
  );
  assert.equal(record.images, 0);
  assert.equal(
    /fixture-private-group-marker-7db2|q{64}/.test(message),
    false,
    "diagnostic leaked fixture content",
  );
  const match = message.match(/fixture_unshared=(\{.*\})\)$/);
  if (!enabled) {
    assert.equal(
      match,
      null,
      "an unlisted app must not receive fixture-only diagnostics",
    );
    return;
  }
  assert.ok(match?.[1], "private fixture diagnostics were not attached");
  let metadata: Metadata;
  try {
    metadata = JSON.parse(match[1]) as Metadata;
  } catch {
    throw new Error("fixture diagnostic metadata was not valid JSON");
  }
  assert.ok(metadata.lost?.some((row) => row.role === "group"));
  assert.ok(metadata.gained?.some((row) => row.role === "group"));
  assert.ok((metadata.lostTotal ?? 0) >= 1 && (metadata.gainedTotal ?? 0) >= 1);
  const allowed = new Set([
    "index",
    "id",
    "parentId",
    "parentRole",
    "role",
    "subrole",
    "depth",
    "childCount",
    "frame",
    "actionCount",
    "enabled",
    "focused",
  ]);
  const roles = new Set([
    "window",
    "group",
    "button",
    "scroll_area",
    "scroll_bar",
    "text_area",
    "text_field",
    "static_text",
    "layout_area",
    "missing",
    "other",
  ]);
  const subroles = new Set([
    "none",
    "standard_window",
    "close_button",
    "zoom_button",
    "minimize_button",
    "other",
  ]);
  const topKeys = new Set([
    "lost",
    "lostTotal",
    "lostSecureOmitted",
    "gained",
    "gainedTotal",
    "gainedSecureOmitted",
    "rowLimit",
  ]);
  assert.ok(
    Object.keys(metadata).every((key) => topKeys.has(key)),
    "unexpected diagnostic top-level field",
  );
  for (const value of [
    metadata.lostTotal,
    metadata.gainedTotal,
    metadata.lostSecureOmitted,
    metadata.gainedSecureOmitted,
    metadata.rowLimit,
  ]) {
    assert.ok(
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
      "invalid diagnostic count",
    );
  }
  assert.ok(
    (metadata.lost?.length ?? 0) <= 8 && (metadata.gained?.length ?? 0) <= 8,
  );
  for (const row of [...(metadata.lost ?? []), ...(metadata.gained ?? [])]) {
    assert.ok(
      Object.keys(row).every((key) => allowed.has(key)),
      "unexpected diagnostic field",
    );
    assert.ok(typeof row.role === "string" && roles.has(row.role));
    assert.ok(typeof row.parentRole === "string" && roles.has(row.parentRole));
    assert.ok(typeof row.subrole === "string" && subroles.has(row.subrole));
    for (const key of [
      "index",
      "id",
      "parentId",
      "depth",
      "childCount",
      "actionCount",
    ]) {
      assert.ok(
        row[key] === null ||
          (typeof row[key] === "number" && Number.isFinite(row[key])),
        "invalid numeric diagnostic field",
      );
    }
    for (const key of ["enabled", "focused"])
      assert.ok(row[key] === null || typeof row[key] === "boolean");
    assert.ok(
      row.frame === null ||
        (Array.isArray(row.frame) &&
          row.frame.length === 4 &&
          row.frame.every(
            (value) => typeof value === "number" && Number.isFinite(value),
          )),
    );
  }
  record.metadata = metadata;
}

async function requireAbsent(file: string) {
  try {
    await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("diagnostic fixture state path already exists");
}

async function launchFixture(app: string, file: string): Promise<number> {
  execFileSync("/usr/bin/open", ["-g", "-n", app, "--args", file], {
    stdio: "pipe",
    timeout: 15_000,
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const state = await readState(file).catch(() => undefined);
    if (state && Number.isSafeInteger(state.pid) && state.pid > 0)
      return state.pid;
    await Bun.sleep(50);
  }
  throw new Error("diagnostic fixture did not identify itself");
}

// Only checks liveness of the returned PID; it never sends a process signal.
function pidExists(pid: number) {
  try {
    const value = execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid="], {
      encoding: "utf8",
      timeout: 5_000,
    });
    return value.trim() === String(pid);
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

export async function verifyFixturePairDiagnostics(
  context: Context,
  evidence: Record<string, unknown>,
) {
  const cases: Record<string, unknown>[] = [];
  evidence.cases = cases;
  let alternatePid: number | undefined;
  let launchAttempted = false;
  const file = resolve(
    context.artifact,
    "non-whitelisted-fingerprint-state.json",
  );
  let failure: unknown;
  let failed = false;
  let cleanupFailure: unknown;
  let cleanupFailed = false;
  try {
    if (
      process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
      execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
        encoding: "utf8",
        timeout: 5_000,
      }).trim() !== "1"
    ) {
      throw new Error("fixture diagnostic E2E requires the verification VM");
    }
    const allowed: Record<string, unknown> = { mode: "fixture-allowed" };
    cases.push(allowed);
    await runProbe(
      context.client,
      context.fixtureStatePath,
      context.fixturePid,
      true,
      allowed,
    );
    const app = resolve(context.artifact, "non-whitelisted-fingerprint.app");
    const executable = resolve(app, "Contents/MacOS/fingerprint-fixture");
    await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
    await copyFile(context.binary, executable);
    await writeFile(
      resolve(app, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.fingerprint-unlisted</string><key>CFBundleName</key><string>Unlisted Fingerprint Fixture</string><key>CFBundleExecutable</key><string>fingerprint-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    signForTests(app);
    await requireAbsent(file);
    await requireAbsent(`${file}.cmd`);
    await requireAbsent(`${file}.cmd.tmp`);
    launchAttempted = true;
    alternatePid = await launchFixture(app, file);
    const denied: Record<string, unknown> = {
      mode: "fixture-unlisted",
      pid: alternatePid,
    };
    cases.push(denied);
    await requireStablePair(context.client, alternatePid, denied);
    await runProbe(context.client, file, alternatePid, false, denied);
  } catch (error) {
    failure = error;
    failed = true;
    evidence.failure = String(error);
  } finally {
    if (alternatePid) {
      try {
        const snapshot = await readState(file);
        if (snapshot.pid !== alternatePid) {
          cleanupFailure = new Error(
            "diagnostic fixture PID changed; no quit command sent",
          );
          cleanupFailed = true;
        } else {
          if (pidExists(alternatePid)) {
            await writeFile(`${file}.cmd.tmp`, "quit", {
              flag: "wx",
              mode: 0o600,
            });
            await rename(`${file}.cmd.tmp`, `${file}.cmd`);
          }
          const deadline = Date.now() + 5_000;
          while (pidExists(alternatePid) && Date.now() < deadline)
            await Bun.sleep(50);
          if (pidExists(alternatePid)) {
            cleanupFailure = new Error(
              "unlisted fixture did not exit after its quit command",
            );
            cleanupFailed = true;
          }
        }
        evidence.cleanup = cleanupFailed
          ? { attempted: true, exited: false, error: String(cleanupFailure) }
          : { attempted: true, exited: true };
      } catch (error) {
        cleanupFailure = error;
        cleanupFailed = true;
        evidence.cleanup = {
          attempted: true,
          exited: false,
          error: String(error),
        };
      }
    } else if (launchAttempted) {
      cleanupFailure = new Error(
        "diagnostic fixture launch unconfirmed; no signal or quit command sent",
      );
      cleanupFailed = true;
      evidence.cleanup = {
        attempted: true,
        exited: false,
        error: String(cleanupFailure),
        statePath: file,
      };
    }
  }
  if (failed && cleanupFailed)
    throw new AggregateError(
      [failure, cleanupFailure],
      "fixture diagnostics and cleanup failed",
    );
  if (failed) throw failure;
  if (cleanupFailed) throw cleanupFailure;
}
