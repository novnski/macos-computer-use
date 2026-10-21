// RM-040D1: observed background AppKit typing. Run only in the headless test VM.
// Private fixture state proves exact text; the public verdict stores only codes, counts and hashes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { rustObservation } from "./rust-observation-result.js";
import { runCoreScenarios } from "./rust-type-text-core.js";
import { runPostconsumeScenarios } from "./rust-type-text-postconsume.js";
import { assertTypeTextTrace } from "./rust-type-text-trace.js";
import { signForTests } from "./sign.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error(
    "rust-type-text runs only in a verified VM via scripts/vm-e2e.ts",
  );

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-type-text-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const exitMarker = `${fixtureState}.selected-text-exit`;
const fixtureDirectory = resolve(artifact, "Native Actions Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/native-actions-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.native-actions";
const sentinel = `D1-PRIVATE-${Date.now()}-Ω🙂`;
const rejectedSecret = `D1-SECURE-${Date.now()}`;
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
function requireTrue(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export type Element = {
  id: string;
  description?: string;
  value?: string;
  secure?: boolean;
  selectedTextRange?: { location: number; length: number } | null;
};
export type Observation = { observationId: string; elements: Element[] };
export type ActionResult = {
  action: string;
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  elements?: Element[];
  effect?: { kind: string; settled?: boolean };
  postReadError?: string;
  typing?: {
    mode: string;
    route: string;
    verified: boolean;
    verification?: string;
    replaced?: { previousLength: number };
  };
};
export type FixtureState = {
  pid: number;
  active: boolean;
  focusTag: string;
  commandRevision: number;
  field: string;
  prefilled: string;
  follow: string;
  followSelectedRange: { location: number; length: number };
  secureUnchanged: boolean;
  selectedTextFault: string;
  selectedTextSetterCalls: number;
  selectedTextAppliedCalls: number;
  selectedTextNoopCalls: number;
  selectedTextReadbackStalls: number;
  valueGetterCallsSinceArm: number;
  valueRaceTriggers: number;
  valueGetterStallFinishedCount: number;
};
export type ToolReply = Awaited<ReturnType<Client["callTool"]>>;
const resultText = (reply: ToolReply) =>
  reply.content.find((item) => item.type === "text")?.text ?? "";
const findElement = (
  observation: { elements?: Element[] },
  description: string,
) => {
  const element = observation.elements?.find(
    (item) => item.description === description,
  );
  requireTrue(element?.id, `missing observed ${description}`);
  return element;
};
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
async function eventually<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error(label);
}

await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "-framework",
    "WebKit",
    "e2e/RustTypeTextFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Native Actions Fixture</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

const userFront = frontmostApp();
const client = new Client({ name: "rust-type-text-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let stderr = "";
let currentScenario = "setup";
const completed: string[] = [];
const refused: Record<string, number> = {};
const verdictPath = resolve(artifact, "result.json");
const recordRefusal = (code: string) => {
  refused[code] = (refused[code] ?? 0) + 1;
};
const check = async (name: string, body: () => Promise<void>) => {
  currentScenario = name;
  await body();
  completed.push(name);
};
const command = async (text: string) => {
  const previous = (await readState()).commandRevision;
  await writeFile(`${fixtureState}.cmd`, text);
  return eventually(
    readState,
    (state) => state.commandRevision > previous,
    "fixture command did not run",
  );
};
const assertNoAuthority = (result: ActionResult, label: string) => {
  requireTrue(result.dispatched === true, `${label}: dispatch not recorded`);
  requireTrue(
    result.requiresObservation === true,
    `${label}: fresh observation not required`,
  );
  requireTrue(
    !result.observationId && !result.elements,
    `${label}: successor authority escaped`,
  );
  requireTrue(
    result.typing?.verified === false &&
      result.typing.verification === "unconfirmed" &&
      (result.postReadError === "text_readback_unconfirmed" ||
        result.postReadError === "text_write_outcome_unknown"),
    `${label}: false verification not reported`,
  );
  requireTrue(result.effect === undefined, `${label}: false effect claimed`);
};

try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState, "main"],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-type-text-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-type-text",
      MACOS_COMPUTER_USE_TASK_ID: "appkit-background-type",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observe = async (): Promise<Observation> => {
    const reply = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 300, max_depth: 12 },
      },
      { timeout: 30_000 },
    );
    requireTrue(reply.isError !== true, "Rust observation failed");
    return rustObservation<Observation>(reply);
  };
  const type = (
    observationId: string,
    text: string,
    options: Record<string, unknown> = {},
  ) =>
    client.callTool(
      {
        name: "mcu_rust_type_text",
        arguments: { observation_id: observationId, text, ...options },
      },
      { timeout: 30_000 },
    );
  const success = async (
    reply: ToolReply,
    label: string,
  ): Promise<ActionResult> => {
    requireTrue(reply.isError !== true, `${label}: refused`);
    const value = JSON.parse(resultText(reply)) as ActionResult;
    requireTrue(
      value.action.length > 0 && value.dispatched,
      `${label}: missing dispatch`,
    );
    requireTrue(
      value.typing !== undefined,
      `${label}: missing typing metadata`,
    );
    requireTrue(
      ["insert", "replace"].includes(value.typing.mode) &&
        ["accessibility", "value"].includes(value.typing.route) &&
        typeof value.typing.verified === "boolean" &&
        ["exact", "unconfirmed"].includes(value.typing.verification ?? ""),
      `${label}: malformed typing metadata`,
    );
    requireTrue(
      isDeepStrictEqual(reply.structuredContent, value),
      `${label}: structured success differs from text result`,
    );
    return value;
  };
  const refusal = async (reply: ToolReply, code: string) => {
    requireTrue(reply.isError === true, `expected ${code} refusal`);
    const outcome =
      code === "type_text_outcome_unknown" || code === "app_terminated"
        ? "unknown"
        : code === "application_not_found"
          ? "error"
          : "refused";
    requireTrue(
      isDeepStrictEqual(reply.structuredContent, {
        ok: false,
        code,
        outcome,
      }),
      `wrong structured ${code} refusal`,
    );
    const message = resultText(reply);
    requireTrue(message.includes(code), `wrong refusal code, expected ${code}`);
    if (outcome === "unknown")
      requireTrue(
        message.includes("observe again") && message.includes("do not replay"),
        `${code}: missing uncertainty guidance`,
      );
    requireTrue(
      !message.includes(rejectedSecret) && !message.includes(sentinel),
      "refusal echoed submitted text",
    );
    recordRefusal(code);
  };

  await runCoreScenarios({
    client,
    check,
    command,
    observe,
    type,
    success,
    refusal,
    readState,
    sentinel,
    rejectedSecret,
  });

  await check("textview_accessibility_route_baseline", async () => {
    await command("clear");
    await command("focus follow");
    const observation = await observe();
    const result = await success(
      await type(observation.observationId, "TextViewBaseline", {
        text_route: "accessibility",
        expected_element_id: findElement(observation, "AppKit text view").id,
      }),
      "TextView baseline insertion",
    );
    requireTrue(
      result.typing?.route === "accessibility" &&
        result.typing.verified === true &&
        result.typing.verification === "exact",
      "TextView baseline insertion was not verified",
    );
    await eventually(
      readState,
      (state) => state.follow === "TextViewBaseline",
      "TextView baseline insertion did not land",
    );
    await command("clear");
  });

  await runPostconsumeScenarios({
    check,
    command,
    observe,
    type,
    refusal,
    readState,
    fixtureState,
  });

  await check("ax_noop_uncertain_and_fresh_recovery", async () => {
    await command("clear");
    await command("focus follow");
    await command("selected-text-fault noop");
    const before = await readState();
    const observation = await observe();
    const uncertain = await success(
      await type(observation.observationId, "Noop", {
        text_route: "accessibility",
      }),
      "no-op AX insert",
    );
    assertNoAuthority(uncertain, "no-op AX insert");
    requireTrue(
      uncertain.typing?.route === "accessibility",
      "no-op changed route",
    );
    const state = await readState();
    requireTrue(
      state.follow === "" &&
        state.selectedTextSetterCalls === before.selectedTextSetterCalls + 1 &&
        state.selectedTextNoopCalls === before.selectedTextNoopCalls + 1,
      "no-op was retried or wrote text",
    );
    await refusal(
      await type(observation.observationId, "Replay"),
      "stale_observation",
    );
    await command("selected-text-fault normal");
    const fresh = await observe();
    const recovered = await success(
      await type(fresh.observationId, "Recovered", {
        text_route: "accessibility",
      }),
      "fresh recovery",
    );
    requireTrue(
      recovered.typing?.verified === true,
      "fresh recovery unverified",
    );
    await eventually(
      readState,
      (value) => value.follow === "Recovered",
      "fresh observation did not recover",
    );
  });

  await check("ax_readback_stall_bounded_and_no_replay", async () => {
    await command("clear");
    await command("focus follow");
    await command("selected-text-readback-stall 1800");
    const before = await readState();
    const observation = await observe();
    const started = performance.now();
    const uncertain = await success(
      await type(observation.observationId, "ReadbackOnce", {
        text_route: "accessibility",
      }),
      "stalled readback",
    );
    const elapsedMs = performance.now() - started;
    requireTrue(elapsedMs < 5_000, "stalled readback exceeded response bound");
    assertNoAuthority(uncertain, "stalled readback");
    await eventually(
      readState,
      (state) =>
        state.follow === "ReadbackOnce" &&
        state.selectedTextReadbackStalls ===
          before.selectedTextReadbackStalls + 1,
      "stalled readback never completed",
      8_000,
    );
    requireTrue(
      (await readState()).selectedTextSetterCalls ===
        before.selectedTextSetterCalls + 1,
      "stalled readback replayed the write",
    );
    await refusal(
      await type(observation.observationId, "Replay"),
      "stale_observation",
    );
    const fresh = await observe();
    requireTrue(
      findElement(fresh, "AppKit text view").value === "ReadbackOnce",
      "fresh read missed stalled write",
    );
  });

  await check("ax_late_uncertain_exactly_once", async () => {
    await command("clear");
    await command("focus follow");
    await command("stall 7000");
    const before = await readState();
    const observation = await observe();
    const started = performance.now();
    const uncertain = await success(
      await type(observation.observationId, "LateOnce", {
        text_route: "accessibility",
      }),
      "late AX insert",
    );
    requireTrue(
      performance.now() - started < 6_500,
      "late AX insert exceeded response bound",
    );
    assertNoAuthority(uncertain, "late AX insert");
    requireTrue(
      uncertain.typing?.route === "accessibility",
      "late insert route changed",
    );
    await eventually(
      readState,
      (state) => state.follow === "LateOnce",
      "late insert never arrived",
      15_000,
    );
    const after = await readState();
    requireTrue(
      after.selectedTextSetterCalls === before.selectedTextSetterCalls + 1 &&
        after.selectedTextAppliedCalls === before.selectedTextAppliedCalls + 1,
      "late AX insert had duplicate dispatch",
    );
    await refusal(
      await type(observation.observationId, "Replay"),
      "stale_observation",
    );
    const fresh = await observe();
    requireTrue(
      findElement(fresh, "AppKit text view").value === "LateOnce",
      "fresh observe missed late arrival",
    );
  });

  await check("target_exit", async () => {
    const observation = await observe();
    fixture?.kill();
    await Promise.race([
      fixture?.exited ?? Promise.resolve(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("fixture did not exit")), 5_000),
      ),
    ]);
    await refusal(
      await type(observation.observationId, "AfterExit"),
      "application_not_found",
    );
  });

  await check("target_exit_during_dispatch", async () => {
    await rm(fixtureState, { force: true });
    fixture = await launchInBackground(
      fixtureDirectory,
      [fixtureState, "main"],
      async () =>
        existsSync(fixtureState) ? (await readState()).pid : undefined,
    );
    await command("focus follow");
    await command("selected-text-fault exit");
    const observation = await observe();
    await refusal(
      await type(observation.observationId, "ExitDuringDispatch", {
        text_route: "accessibility",
      }),
      "app_terminated",
    );
    await Promise.race([
      fixture.exited,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("dispatch exit did not finish")),
          5_000,
        ),
      ),
    ]);
    requireTrue(existsSync(exitMarker), "dispatch exit hook did not run");
  });

  assertUserFocusKept(userFront, "Rust type text");
  await client.close();
  const traceText = await readFile(traceFile, "utf8");
  const privateStateText = await readFile(fixtureState, "utf8");
  const traceEvents = assertTypeTextTrace(traceText);
  for (const forbidden of [
    sentinel,
    rejectedSecret,
    "hunter2",
    "Keep this text",
    "LateOnce",
    "Recovered",
    "ReadbackOnce",
    "NoStaleWrite",
    "NoWriteOnSlowRead",
    "TextViewBaseline",
    "ExitDuringDispatch",
  ]) {
    requireTrue(
      !traceText.includes(forbidden) && !stderr.includes(forbidden),
      "text leaked to trace or stderr",
    );
  }
  requireTrue(stderr.length === 0, "Rust server emitted stderr");

  // Legacy substitution journals contain only preferences. The D1 path must not add typed text.
  const journalDirectory = resolve(
    homedir(),
    "Library/Application Support/macos-computer-use/substitutions",
  );
  if (existsSync(journalDirectory)) {
    for (const name of await readdir(journalDirectory)) {
      const path = resolve(journalDirectory, name);
      const value = await readFile(path, "utf8").catch(() => "");
      requireTrue(
        !value.includes(sentinel) && !value.includes(rejectedSecret),
        "text leaked to substitution journal",
      );
    }
  }
  const verdict = {
    suite: "rust-type-text",
    outcome: "passed",
    scenarios: completed,
    counts: {
      scenarios: completed.length,
      refusals: refused,
      selectedTextCallsBeforeExit: (await readState()).selectedTextSetterCalls,
      dispatchExitMarker: existsSync(exitMarker),
      traceEvents,
    },
    digests: {
      fixtureStateSha256: sha256(privateStateText),
      traceSha256: sha256(traceText),
    },
    privacy: {
      trace: "clear",
      stderr: "clear",
      publicArtifact: "digests-and-codes-only",
      journals: "clear",
    },
  };
  const publicText = `${JSON.stringify(verdict, null, 2)}\n`;
  requireTrue(
    !publicText.includes(sentinel) && !publicText.includes(rejectedSecret),
    "text leaked to public verdict",
  );
  await writeFile(verdictPath, publicText);
  console.log(`rust type text passed: ${artifact}`);
} catch (error) {
  await writeFile(
    resolve(privateDirectory, "failure.txt"),
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    { mode: 0o600 },
  );
  await writeFile(
    verdictPath,
    `${JSON.stringify({ suite: "rust-type-text", outcome: "failed", failedScenario: currentScenario, completed, refusalCounts: refused }, null, 2)}\n`,
  );
  throw new Error(
    `rust type text failed: ${currentScenario}; private evidence: ${artifact}`,
  );
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}
