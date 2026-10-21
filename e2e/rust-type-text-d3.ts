// RM-040D3 substitutions owner and restoration E2E. Run only through scripts/vm-e2e.ts.
// Exact preferences and submitted text stay in private evidence; result.json is safe to share.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  verifyJavascriptNativeOwner,
  verifySubstitutionSchema,
} from "./rust-js-native-coexistence.js";
import { stopBackgroundApp, stopChild } from "./rust-type-text-d2-cleanup.js";
import {
  callText,
  eventually,
  observe,
  requireSuccess,
  requireTrue,
  resultText,
  type ToolReply,
} from "./rust-type-text-d2-core.js";
import { assertNoTextLeaks } from "./rust-type-text-d2-privacy.js";
import { runD3Faults } from "./rust-type-text-d3-faults.js";
import { journals } from "./rust-type-text-d3-journal.js";
import { runD3Owner } from "./rust-type-text-d3-owner.js";
import {
  type DomainState,
  keys,
  preferences,
  sameDomain,
} from "./rust-type-text-d3-preferences.js";
import {
  type Result,
  repeatCommand,
  runD3Protocol,
  type Substitutions,
} from "./rust-type-text-d3-protocol.js";
import { runD3Refusals } from "./rust-type-text-d3-refusals.js";
import {
  prepareD3Fixture,
  type Runtime,
  startD3Runtime,
} from "./rust-type-text-d3-runtime.js";
import { runD3Sandbox } from "./rust-type-text-d3-sandbox.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error(
    "rust-type-text-d3 runs only in a verified VM via scripts/vm-e2e.ts",
  );

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, "artifacts/rust-type-text-d3-" + Date.now());
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "server-trace.jsonl");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const fixtureState = resolve(privateDirectory, "fixture-state.json");
const appDir = resolve(artifact, "Rust Type Text D3 Fixture.app");
const binary = resolve(appDir, "Contents/MacOS/rust-type-text-d3-fixture");
const bundleId = "dev.novnski.macos-computer-use.fixture.rust-type-text-d3";
const journalDir = resolve(
  homedir(),
  "Library/Application Support/macos-computer-use/substitutions/rust",
);
const verdictPath = resolve(artifact, "result.json");
const privateEvidence = resolve(privateDirectory, "evidence.jsonl");
const preferenceBinary = resolve(privateDirectory, "preferences");
const prefs = preferences(preferenceBinary);
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const domainState = () => prefs.read(bundleId);
const seedDomain = () => prefs.seed(bundleId);
const same = sameDomain;
type FixtureState = {
  pid: number;
  commandRevision: number;
  follow: string;
  focusTag: string;
  selectedTextSetterCalls: number;
  selectedTextAppliedCalls: number;
};
const submitted: string[] = [];
const completed: string[] = [];
const timings: Record<string, number> = {};
const ownerDiagnostics: string[] = [];
let falseHex: string;
let globalBefore: DomainState;
const assertGlobalUnchanged = () => {
  const current = prefs.readKeys("NSGlobalDomain");
  requireTrue(same(current, globalBefore), "actual global preferences changed");
  return current;
};
const {
  files: journalFiles,
  one: oneJournal,
  none: noJournal,
  copies: journalCopies,
} = journals({
  directory: journalDir,
  bundleId,
  privateDirectory,
  submitted,
  falseHex: () => falseHex,
});
let scenario = "setup";
let fixture: BackgroundApp | undefined;
let runtime: Runtime | undefined;
const userFront = frontmostApp();
const check = async (
  name: string,
  body: () => Promise<Record<string, unknown>>,
) => {
  scenario = name;
  const started = performance.now();
  const detail = await body();
  await appendFile(
    privateEvidence,
    JSON.stringify({
      name,
      detail,
      fixture: existsSync(fixtureState) ? await state() : null,
      domain: domainState(),
      global: { before: globalBefore, after: prefs.readKeys("NSGlobalDomain") },
    }) + "\n",
    { mode: 0o600 },
  );
  completed.push(name);
  timings[name] = Math.round(performance.now() - started);
};
const state = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8")) as FixtureState;
const command = async (value: string) => {
  const revision = (await state()).commandRevision;
  await writeFile(fixtureState + ".cmd", value, { mode: 0o600 });
  return eventually(
    state,
    (s) => s.commandRevision > revision,
    "fixture command " + value,
  );
};
const focusFollow = async () => {
  await command("clear");
  await command("focus follow");
  await eventually(
    state,
    (s) => s.focusTag === "follow",
    "fixture follow focus",
  );
};
const armGate = () => command("insert-gate");
const enteredGate = () =>
  eventually(
    async () => existsSync(fixtureState + ".insert-gate-entered"),
    Boolean,
    "D3 insert gate not entered",
  );
const releaseGate = () =>
  writeFile(fixtureState + ".insert-gate-release", "", { mode: 0o600 });
const observed = async () => {
  const pid = (await state()).pid;
  return eventually(
    () => observe(requireRuntime().client, bundleId, 300, 12),
    (o) =>
      o.app.pid === pid &&
      o.elements.some((item) => item.description === "AppKit text view"),
    "D3 fixture observation",
  );
};
const requireRuntime = () => {
  requireTrue(runtime, "Rust D3 runtime is not running");
  return runtime;
};
const call = (observationId: string, text: string, signal?: AbortSignal) => {
  submitted.push(text);
  return callText(
    requireRuntime().client,
    observationId,
    text,
    { text_route: "accessibility", disable_substitutions: true },
    signal,
  );
};
const parse = (reply: ToolReply): Result => {
  const value = JSON.parse(resultText(reply)) as Result;
  requireTrue(
    isDeepStrictEqual(reply.structuredContent, value),
    "D3 structured/text result mismatch",
  );
  return value;
};
const report = (reply: ToolReply): Substitutions => {
  const result = parse(reply);
  requireTrue(result.substitutions, "D3 missing substitutions report");
  return result.substitutions;
};
const requireRestored = async (before: DomainState) => {
  const after = await eventually(
    async () => domainState(),
    (after) => same(after, before),
    "fixture domain not exactly restored",
    10_000,
  );
  assertGlobalUnchanged();
  return after;
};
const suspended = async () => {
  const current = await eventually(
    async () => domainState(),
    (current) => keys.every((key) => current[key] === falseHex),
    "D3 app-domain suspension was not visible",
  );
  assertGlobalUnchanged();
  return current;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const killExact = (pid: number, expected: string) => {
  const commandLine = execFileSync(
    "ps",
    ["-p", String(pid), "-o", "command="],
    { encoding: "utf8" },
  );
  requireTrue(
    commandLine.includes(expected),
    "refusing to kill unrelated process",
  );
  process.kill(pid, "SIGKILL");
};
const stopRuntime = async () => {
  const active = runtime;
  runtime = undefined;
  if (!active) return;
  await active.client.close().catch(() => {});
  await stopChild(active.host, "D3 engine host");
};
const startRuntime = async (
  generation: number,
  ownerProtocolFixture?: string,
) => {
  runtime = await startD3Runtime(
    {
      root,
      socketPath,
      readyPath,
      stopPath,
      policyPath,
      traceFile,
      ownerProtocolFixture,
    },
    generation,
  );
  return runtime;
};

let allStderr = "";
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
try {
  await prepareD3Fixture({
    root,
    appDir,
    binary,
    bundleId,
    preferenceBinary,
    policyPath,
  });
  await startRuntime(1);
  requireTrue(
    (await journalFiles()).length === 0,
    "previous D3 journal was not recovered",
  );
  seedDomain();
  const baseline = domainState();
  falseHex = baseline.WebAutomaticDashSubstitutionEnabled as string;
  globalBefore = prefs.readKeys("NSGlobalDomain");
  const unrelatedDomain = bundleId + ".unrelated";
  prefs.seed(unrelatedDomain);
  const unrelatedBefore = prefs.read(unrelatedDomain);
  requireTrue(
    baseline.NSAutomaticPeriodSubstitutionEnabled === null,
    "absent-key precondition failed",
  );
  requireTrue(typeof falseHex === "string", "already-off precondition failed");
  requireTrue(
    baseline.NSAutomaticCapitalizationEnabled !==
      baseline.NSAutomaticSpellingCorrectionEnabled,
    "integer prior precondition failed",
  );
  fixture = await launchInBackground(
    appDir,
    [fixtureState, "--accessory"],
    async () => (existsSync(fixtureState) ? (await state()).pid : undefined),
  );
  assertUserFocusKept(userFront, "D3 fixture launch");

  await check("public_schema_accepts_disable_substitutions", () =>
    verifySubstitutionSchema(requireRuntime().client),
  );

  await check("javascript_generation_preserves_native_owner", () =>
    verifyJavascriptNativeOwner({
      client: requireRuntime().client,
      focusFollow,
      observed,
      call,
      report,
      state,
      requireRestored: () => requireRestored(baseline),
      noJournal,
    }),
  );

  await check("app_domain_snapshot_and_exact_restoration", async () => {
    await focusFollow();
    const o = await observed();
    const text = 'D3-PRIVATE-"Hi"--teh-' + Date.now() + "-Ω";
    const reply = await call(o.observationId, text);
    const result = requireSuccess(reply, "D3 guarded insertion");
    const substitutions = report(reply);
    requireTrue(
      substitutions.suspension === "app_domain" &&
        substitutions.domain === bundleId,
      "D3 suspension did not target fixture domain",
    );
    requireTrue(
      substitutions.alreadyOff?.includes("WebAutomaticDashSubstitutionEnabled"),
      "existing false key was not identified",
    );
    requireTrue(
      substitutions.suspended?.includes("NSAutomaticPeriodSubstitutionEnabled"),
      "absent key was not suspended",
    );
    requireTrue(
      substitutions.restoration === "restored",
      "D3 restoration not confirmed",
    );
    requireTrue(
      substitutions.keys?.NSAutomaticPeriodSubstitutionEnabled === "restored",
      "absent key restoration not reported",
    );
    requireTrue(result.typing?.verified === true, "D3 text was not read back");
    await eventually(state, (s) => s.follow === text, "D3 exact text readback");
    await requireRestored(baseline);
    await noJournal();
    return { suspension: substitutions, valueSha256: sha256(text) };
  });

  await check("live_journal_snapshot_and_user_change", async () => {
    await focusFollow();
    await armGate();
    const o = await observed();
    const text = "D3-USER-CHANGE-" + Date.now();
    const pending = call(o.observationId, text).catch(() => undefined);
    await suspended();
    await enteredGate();
    const globalDuring = assertGlobalUnchanged();
    const journal = await oneJournal(baseline);
    const written = journal.data.written as string[];
    requireTrue(
      written.includes("NSAutomaticPeriodSubstitutionEnabled"),
      "journal omitted absent key",
    );
    requireTrue(
      written.includes("NSAutomaticCapitalizationEnabled"),
      "journal omitted typed prior key",
    );
    prefs.userChange(bundleId);
    const userChanges = domainState();
    await releaseGate();
    const reply = await pending;
    const substitutions =
      reply?.isError === false ? parse(reply).substitutions : undefined;
    requireTrue(substitutions?.keys, "conditional restore report missing");
    for (const key of [
      "NSAutomaticDashSubstitutionEnabled",
      "NSAutomaticQuoteSubstitutionEnabled",
      "NSAutomaticPeriodSubstitutionEnabled",
    ])
      requireTrue(
        substitutions.keys[key] === "preserved_user_change",
        "D3 did not report conditional restoration",
      );
    await eventually(
      async () => domainState(),
      (current) =>
        [
          "NSAutomaticDashSubstitutionEnabled",
          "NSAutomaticQuoteSubstitutionEnabled",
          "NSAutomaticPeriodSubstitutionEnabled",
        ].every((key) => current[key] === userChanges[key]),
      "external change not preserved",
    );
    const after = domainState();
    requireTrue(
      same(
        {
          ...after,
          ...Object.fromEntries(
            [
              "NSAutomaticDashSubstitutionEnabled",
              "NSAutomaticQuoteSubstitutionEnabled",
              "NSAutomaticPeriodSubstitutionEnabled",
            ].map((key) => [key, baseline[key]]),
          ),
        },
        baseline,
      ),
      "D3 changed an unrelated preference",
    );
    prefs.restore(bundleId, baseline);
    await requireRestored(baseline);
    await noJournal();
    return {
      journalMode: "0600",
      journalSha256: sha256(journal.raw),
      restoration: substitutions?.keys ?? "verified_by_domain_readback",
      userChangePreserved: true,
      globalDuring,
    };
  });

  await check("substituted_readback_is_unverified_without_replay", async () => {
    await focusFollow();
    await command("selected-text-fault substitute");
    const before = await state();
    const observation = await observed();
    const reply = await call(
      observation.observationId,
      "D3-MISMATCH-" + Date.now(),
    );
    const result = parse(reply);
    requireTrue(
      result.typing?.verified === false &&
        result.postReadError === "substitutions_applied",
      "substitution mismatch was not classified",
    );
    requireTrue(
      !result.observationId && !result.elements && !result.effect,
      "substitution mismatch returned replay authority",
    );
    await requireRestored(baseline);
    await noJournal();
    await observed();
    const after = await state();
    requireTrue(
      after.selectedTextSetterCalls === before.selectedTextSetterCalls + 1,
      "substitution mismatch replayed insertion",
    );
    await command("selected-text-fault normal");
    return { verified: false, setterDelta: 1, noReplayAuthority: true };
  });

  await runD3Owner({
    root,
    bundleId,
    privateDirectory,
    baseline,
    check,
    oneJournal,
    noJournal,
    restore: () => requireRestored(baseline),
    suspended,
    killExact,
    alive,
    diagnostics: ownerDiagnostics,
  });
  await runD3Refusals({
    root,
    bundleId,
    privateDirectory,
    journalDirectory: journalDir,
    prefs,
    check,
    diagnostics: ownerDiagnostics,
    assertGlobalUnchanged,
  });
  await runD3Sandbox({
    root,
    artifact,
    privateDirectory,
    journalDirectory: journalDir,
    prefs,
    check,
    client: requireRuntime().client,
    submitted,
    assertGlobalUnchanged,
  });
  await runD3Protocol({
    root,
    privateDirectory,
    check,
    focusFollow,
    observed,
    call,
    state,
    armGate,
    enteredGate,
    releaseGate,
    fixtureState,
    parse,
    stopRuntime,
    startRuntime,
    unchanged: () => requireRestored(baseline),
    noJournal,
    collectStderr: () => {
      allStderr += requireRuntime().stderr.join("");
    },
  });

  requireTrue(fixture, "D3 fixture missing");
  await runD3Faults({
    check,
    focusFollow,
    command,
    observed,
    call,
    state,
    armGate,
    enteredGate,
    releaseGate,
    suspended,
    oneJournal: () => oneJournal(baseline),
    noJournal,
    restore: () => requireRestored(baseline),
    journalFiles,
    quoteIsFalse: () =>
      domainState().NSAutomaticQuoteSubstitutionEnabled === falseHex,
    alive,
    killExact,
    hostPid: () => requireRuntime().host.pid,
    collectStderr: () => {
      allStderr += requireRuntime().stderr.join("");
    },
    stopRuntime,
    startRuntime,
    parse,
    fixture,
    fixtureState,
  });
  await check("app_domain_only_and_no_fixture_gate_timeouts", async () => {
    requireTrue(
      same(prefs.readKeys("NSGlobalDomain"), globalBefore),
      "global preferences changed",
    );
    requireTrue(
      same(prefs.read(unrelatedDomain), unrelatedBefore),
      "unrelated app domain changed",
    );
    requireTrue(
      !existsSync(fixtureState + ".insert-gate-timeout"),
      "fixture gate timed out",
    );
    for (const path of [fixtureState, traceFile, privateEvidence])
      if (existsSync(path))
        requireTrue(
          ((await stat(path)).mode & 0o777) === 0o600,
          "private evidence file mode is not 0600",
        );
    return {
      globalUnchanged: true,
      unrelatedUnchanged: true,
      gatesReleased: true,
    };
  });
  assertUserFocusKept(userFront, "D3 substitutions");
  allStderr += requireRuntime().stderr.join("");
  await stopRuntime();
  const trace = existsSync(traceFile) ? await readFile(traceFile, "utf8") : "";
  requireTrue(trace.trim().length > 0, "D3 server trace was not produced");
  await writeFile(resolve(privateDirectory, "stderr.txt"), allStderr, {
    mode: 0o600,
  });
  const evidence = await readFile(privateEvidence, "utf8");
  const sourceFiles = (await readdir(resolve(root, "e2e")))
    .filter(
      (name) =>
        name.startsWith("rust-type-text-d3") ||
        [
          "RustTypeTextFixture.swift",
          "RustTypeTextD3Preferences.swift",
        ].includes(name),
    )
    .sort();
  const sourceDigests = Object.fromEntries(
    await Promise.all(
      sourceFiles.map(async (name) => [
        name,
        sha256(await readFile(resolve(root, "e2e", name), "utf8")),
      ]),
    ),
  );
  const publicResult = {
    suite: "rust-type-text-d3",
    outcome: "passed",
    scenarioCount: completed.length,
    scenarios: completed,
    timingsMs: timings,
    submittedCount: submitted.length,
    journalMode: "0600",
    reproduce: repeatCommand,
    sourceDigests,
    digests: {
      traceSha256: sha256(trace),
      privateEvidenceSha256: sha256(evidence),
    },
  };
  const publicText = JSON.stringify(publicResult, null, 2) + "\n";
  assertNoTextLeaks(
    trace,
    allStderr,
    journalCopies.concat(ownerDiagnostics).join("\n"),
    publicText,
    submitted,
    [],
  );
  await writeFile(verdictPath, publicText);
  console.log("rust type text D3 passed: " + artifact);
} catch (error) {
  if (runtime) allStderr += runtime.stderr.join("");
  await writeFile(resolve(privateDirectory, "stderr.txt"), allStderr, {
    mode: 0o600,
  });
  await writeFile(
    resolve(privateDirectory, "failure.txt"),
    scenario +
      "\n" +
      (error instanceof Error
        ? (error.stack ?? error.message)
        : String(error)) +
      "\n",
    { mode: 0o600 },
  );
  await writeFile(
    verdictPath,
    JSON.stringify(
      {
        suite: "rust-type-text-d3",
        outcome: "failed",
        failedScenario: scenario,
        completedCount: completed.length,
        reproduce: repeatCommand,
      },
      null,
      2,
    ) + "\n",
  );
  throw new Error(
    "rust type text D3 failed: " + scenario + "; private evidence: " + artifact,
  );
} finally {
  await releaseGate().catch(() => {});
  await stopRuntime();
  await stopBackgroundApp(fixture, "D3 fixture");
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}
