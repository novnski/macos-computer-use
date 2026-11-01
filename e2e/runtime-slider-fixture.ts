// Independent VM-only native slider regression oracle. Failure inventory written before this
// fixture: direct AXValue is sent as text or retried after unknown delivery; a successful but
// ignored set falls through to a step; a stepper consumes its one-use observation more than
// once; ignored/no-progress steps loop or replay; overshoot chooses the farther value; output
// claims verified success or not-delivered after a dispatch; fixture effects are inferred from
// server output instead of independently counted by the native app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { signForTests } from "./sign.js";

type Counter = {
  value: number;
  setterCalls: number;
  stepCalls: number;
  receivedNumber: boolean;
};
type State = {
  pid: number;
  active: boolean;
  sequence: number;
  direct: Counter;
  stepper: Counter;
};
type Observation = {
  observationId: string;
  elements: { elementId: string; identifier?: string }[];
};
type Envelope = {
  ok: boolean;
  data?: {
    dispatched?: boolean;
    observationId?: string;
    slider?: {
      route?: string;
      requested?: number;
      value?: number;
      steps?: number;
    };
  };
  error?: {
    code?: string;
    message?: string;
    details?: {
      outcome?: string;
      replay?: boolean;
      requiresObservation?: boolean;
    };
  };
};

export async function verifyRuntimeSliderSafety(options: {
  client: Client;
  root: string;
  directory: string;
  results: unknown[];
  env: Record<string, string>;
}) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only fixture");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const { client, root, directory, results, env } = options;
  const artifact = resolve(directory, "numeric-slider-safety");
  const bundle = resolve(artifact, "Runtime Slider Fixture.app");
  const executable = resolve(bundle, "Contents/MacOS/runtime-slider-fixture");
  const statePath = resolve(artifact, "state.json");
  await mkdir(resolve(bundle, "Contents/MacOS"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    resolve(bundle, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.runtime-slider</string><key>CFBundleName</key><string>Runtime Slider Fixture</string><key>CFBundleExecutable</key><string>runtime-slider-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      resolve(root, "e2e/runtime-slider-fixture.swift"),
      "-o",
      executable,
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 },
  );
  signForTests(bundle);
  const evidence: { cases: unknown[] } = { cases: [] };
  results.push({ numericSliderSafety: evidence });
  let fixture: BackgroundApp | undefined;
  const foreign = new Client({ name: "runtime-slider-foreign", version: "1" });
  const foreignTransport = new StdioClientTransport({
    ...productLaunch(root, "mcp", env),
    stderr: "pipe",
  });
  let foreignStderr = "";
  foreignTransport.stderr?.on("data", (chunk) => {
    foreignStderr += String(chunk).slice(
      0,
      Math.max(0, 8192 - foreignStderr.length),
    );
  });
  const state = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as State;
  async function until(test: (value: State) => boolean, label: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const value = await state();
      if (test(value)) return value;
      await sleep(25);
    }
    assert.fail(`fixture did not reach ${label}`);
  }
  async function command(value: string) {
    const sequence = (await state()).sequence;
    const temporary = `${statePath}.command.tmp`;
    await writeFile(temporary, value);
    await rename(temporary, `${statePath}.cmd`);
    return until((value) => value.sequence > sequence, `command ${value}`);
  }
  async function call(
    name: string,
    args: Record<string, unknown>,
    owner: Client = client,
  ) {
    const reply = await owner.callTool(
      { name, arguments: args },
      { timeout: 30000 },
    );
    const fallback = reply.content.find((part) => part.type === "text");
    const body = (reply.structuredContent ??
      JSON.parse(
        fallback?.type === "text" ? fallback.text : "null",
      )) as Envelope;
    evidence.cases.push({
      name,
      args,
      session: owner === client ? "owner" : "foreign",
      reply,
    });
    return body;
  }
  async function observe(identifier: string) {
    assert(fixture, "fixture is running");
    const body = await call("macos_observe", {
      app: String(fixture.pid),
      limit: 100,
      max_depth: 8,
    });
    assert.equal(body.ok, true, "native fixture observation succeeded");
    const observation = body.data as unknown as Observation;
    const element = observation.elements.find(
      (item) => item.identifier === identifier,
    );
    assert(element, `actual observed slider ${identifier}`);
    return {
      observationId: observation.observationId,
      elementId: element.elementId,
    };
  }
  async function unchanged(expected: State, label: string) {
    await sleep(600); // Longer than the 300ms native settle window; no retry is sent.
    const value = await state();
    evidence.cases.push({ label, state: value });
    assert.equal(value.active, false, "fixture stays in the background");
    assert.deepEqual(
      value.direct,
      expected.direct,
      `${label}: direct setter/step counters`,
    );
    assert.deepEqual(
      value.stepper,
      expected.stepper,
      `${label}: stepper counters`,
    );
  }
  let primaryFailure: unknown;
  let primaryFailed = false;
  const cleanupFailures: Error[] = [];
  try {
    await foreign.connect(foreignTransport);
    assert(foreignTransport.pid, "foreign client has its own MCP process");
    fixture = await launchInBackground(
      bundle,
      [statePath],
      async () => (await state()).pid,
    );
    await sleep(150); // Let the private fixture publish its window/Accessibility tree.
    await command("direct-ignore");
    const directStarted = Date.now();
    const ignoredDirect = await call("macos_set_value", {
      ...(await observe("runtime.slider.direct")),
      text: "0.5",
    });
    assert(
      Date.now() - directStarted < 5000,
      "ignored direct set terminates within a bounded deadline",
    );
    assert.equal(ignoredDirect.ok, false);
    assert.equal(ignoredDirect.error?.code, "value_not_confirmed");
    assert.equal(ignoredDirect.error?.details?.outcome, "unknown");
    assert.equal(ignoredDirect.error?.details?.requiresObservation, true);
    assert.equal(ignoredDirect.error?.details?.replay, false);
    assert.match(ignoredDirect.error?.message ?? "", /observe.*never replay/i);
    const directAfter = await until(
      (value) => value.direct.setterCalls === 1,
      "one ignored setter",
    );
    assert.equal(
      directAfter.direct.receivedNumber,
      true,
      "AXValue was a numeric object",
    );
    assert.equal(
      directAfter.direct.stepCalls,
      0,
      "no automatic fallback after uncertain set",
    );
    assert.equal(directAfter.direct.value, 0.75);
    await unchanged(directAfter, "ignored direct value is not replayed");

    await command("direct-normal");
    const direct = await call("macos_set_value", {
      ...(await observe("runtime.slider.direct")),
      text: "0.4",
    });
    assert.equal(direct.ok, true, "settable numeric value succeeded");
    assert.deepEqual(direct.data?.slider, {
      route: "value",
      requested: 0.4,
      value: 0.4,
      steps: 0,
    });
    const directSet = await until(
      (value) => value.direct.value === 0.4,
      "numeric value readback",
    );
    assert.equal(directSet.direct.setterCalls, 1);
    assert.equal(directSet.direct.stepCalls, 0);
    assert.equal(directSet.direct.receivedNumber, true);
    await unchanged(directSet, "successful direct value is not repeated");

    // Failure-first cross-session oracle: the owner observes once; a different MCP session
    // receives only stale_observation for invalid input, effect preflight and a zero-step no-op.
    // The attempted calls must not expose current/range values, dispatch input or retire the
    // owner's authority. The owner then proves that original token is usable.
    await command("step-normal");
    const ownerTarget = await observe("runtime.slider.stepper");
    const beforeForeign = await state();
    assert.equal(beforeForeign.stepper.value, 0.75);
    const foreignInvalid = await call(
      "macos_set_value",
      { ...ownerTarget, text: "loud" },
      foreign,
    );
    assert.equal(
      foreignInvalid.ok,
      false,
      "invalid foreign input cannot succeed",
    );
    const foreignEffect = await call(
      "macos_set_value",
      { ...ownerTarget, text: "loud", effect: "full" },
      foreign,
    );
    assert.equal(
      foreignEffect.ok,
      false,
      "foreign effect preflight cannot succeed",
    );
    // Foreign foreground lease must refuse before policy/idle/native preparation as well.
    const foreignLease = await call(
      "macos_click",
      {
        ...ownerTarget,
        foreground: "lease",
        leaseIdleMs: 250,
        leaseTimeoutMs: 250,
      },
      foreign,
    );
    assert.equal(
      foreignLease.ok,
      false,
      "foreign foreground lease cannot succeed",
    );
    const foreignNoop = await call(
      "macos_set_value",
      { ...ownerTarget, text: "0.75" },
      foreign,
    );
    if (foreignNoop.ok)
      assert.equal(
        foreignNoop.data?.dispatched,
        false,
        "unexpected foreign success must not send input",
      );
    for (const [label, response] of [
      ["invalid", foreignInvalid],
      ["effect", foreignEffect],
      ["lease", foreignLease],
      ["no-op", foreignNoop],
    ] as const) {
      assert.equal(response.ok, false, `foreign ${label} must be refused`);
      assert.equal(response.error?.code, "stale_observation");
      assert.equal(response.error?.details?.replay, false);
      assert.equal(
        response.data?.observationId,
        undefined,
        "foreign call never receives successor authority",
      );
      assert.equal(
        response.data?.slider,
        undefined,
        "foreign call never receives slider values",
      );
      assert.doesNotMatch(
        JSON.stringify(response),
        /slider takes a number|current value|0\.75/i,
        "foreign refusal does not disclose the slider's current value or range",
      );
    }
    // Activity is another public session surface: refused foreign requests may create entries,
    // but must not copy the owner's app identity or target geometry into the foreign session.
    let activityRows: {
      operation?: string;
      appPid?: number | null;
      appName?: string | null;
      targetKey?: string | null;
      target?: unknown;
      windowBounds?: unknown;
    }[] = [];
    for (let attempt = 0; attempt < 80; attempt++) {
      const reply = await foreign.callTool({
        name: "js",
        arguments: {
          code: "nodeRepl.write(JSON.stringify(await cua.getActivity({emit:false})))",
        },
      });
      assert.notEqual(reply.isError, true, "foreign activity read succeeds");
      for (const part of reply.content) {
        if (part.type !== "text" || !part.text.startsWith("[")) continue;
        try {
          const parsed: unknown = JSON.parse(part.text);
          if (Array.isArray(parsed)) activityRows = parsed;
        } catch {
          /* Bootstrap/app notices are not JSON activity arrays. */
        }
      }
      if (
        activityRows.filter((row) => row.operation === "set_value").length >= 3
      )
        break;
      await sleep(50);
    }
    const foreignActions = activityRows.filter(
      (row) => row.operation === "set_value",
    );
    assert(
      foreignActions.length >= 3,
      "foreign activity entries are observable for privacy checks",
    );
    for (const row of foreignActions) {
      assert.equal(
        row.appPid,
        null,
        "foreign activity does not disclose the owner's app PID",
      );
      assert.equal(
        row.appName,
        null,
        "foreign activity does not disclose the owner's app name",
      );
      assert.equal(
        row.targetKey,
        null,
        "foreign activity does not disclose the owner's target key",
      );
      assert.equal(row.target, null);
      assert.equal(row.windowBounds, null);
    }
    evidence.cases.push({ foreignActivity: foreignActions });
    await unchanged(
      beforeForeign,
      "foreign invalid/effect/no-op calls do not touch either slider",
    );
    const ownerNoop = await call("macos_set_value", {
      ...ownerTarget,
      text: "0.75",
    });
    assert.equal(
      ownerNoop.ok,
      true,
      "owner can still use the original authority",
    );
    assert.equal(
      ownerNoop.data?.dispatched,
      false,
      "already-at-goal performs no native action",
    );
    assert.deepEqual(ownerNoop.data?.slider, {
      route: "increment",
      requested: 0.75,
      value: 0.75,
      steps: 0,
    });
    await unchanged(
      beforeForeign,
      "owner no-op does not dispatch a setter or step",
    );
    const consumedNoop = await call("macos_set_value", {
      ...ownerTarget,
      text: "0.625",
    });
    assert.equal(
      consumedNoop.ok,
      false,
      "a successful no-op cannot mint multiple successors",
    );
    assert.equal(consumedNoop.error?.code, "stale_observation");
    await unchanged(
      beforeForeign,
      "reusing consumed no-op authority sends nothing",
    );

    await command("step-normal");
    const mutationTarget = await observe("runtime.slider.stepper");
    const foreignAgain = await call(
      "macos_set_value",
      { ...mutationTarget, text: "0.75" },
      foreign,
    );
    assert.equal(foreignAgain.ok, false);
    assert.equal(foreignAgain.error?.code, "stale_observation");
    const ownerMutation = await call("macos_set_value", {
      ...mutationTarget,
      text: "0.625",
    });
    assert.equal(
      ownerMutation.ok,
      true,
      "foreign no-op did not consume the owner's original token",
    );
    assert.deepEqual(ownerMutation.data?.slider, {
      route: "increment",
      requested: 0.625,
      value: 0.625,
      steps: 1,
    });
    const afterOwnerMutation = await until(
      (value) => value.stepper.value === 0.625,
      "owner's one real step",
    );
    assert.equal(afterOwnerMutation.stepper.stepCalls, 1);
    assert.equal(afterOwnerMutation.stepper.setterCalls, 0);
    await unchanged(
      afterOwnerMutation,
      "only the owner's one step was dispatched",
    );

    await command("step-normal");
    const stepTarget = await observe("runtime.slider.stepper");
    const stepped = await call("macos_set_value", {
      ...stepTarget,
      text: "0.6",
    });
    assert.equal(
      stepped.ok,
      true,
      "one observation authorizes the bounded step sequence",
    );
    assert.deepEqual(stepped.data?.slider, {
      route: "increment",
      requested: 0.6,
      value: 0.625,
      steps: 3,
    });
    const steppedState = await until(
      (value) => value.stepper.value === 0.625,
      "nearest stepper value",
    );
    assert.equal(steppedState.stepper.setterCalls, 0);
    assert.equal(
      steppedState.stepper.stepCalls,
      3,
      "two decrements and one closer-value correction",
    );
    // This is a different requested value after a verified success, deliberately submitted with
    // the old token to prove the entire multi-step action consumed its authority exactly once.
    const stale = await call("macos_set_value", { ...stepTarget, text: "0.5" });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "stale_observation");
    assert.equal(stale.error?.details?.replay, false);
    await unchanged(steppedState, "completed steps are not repeated");

    await command("step-ignore");
    const stepStarted = Date.now();
    const ignoredStep = await call("macos_set_value", {
      ...(await observe("runtime.slider.stepper")),
      text: "0.5",
    });
    assert(
      Date.now() - stepStarted < 5000,
      "ignored step terminates within a bounded deadline",
    );
    assert.equal(ignoredStep.ok, false);
    assert.equal(ignoredStep.error?.code, "value_not_confirmed");
    assert.equal(ignoredStep.error?.details?.outcome, "unknown");
    assert.equal(ignoredStep.error?.details?.requiresObservation, true);
    assert.equal(ignoredStep.error?.details?.replay, false);
    const stepAfter = await until(
      (value) => value.stepper.stepCalls === 1,
      "one ignored step",
    );
    assert.equal(stepAfter.stepper.setterCalls, 0);
    assert.equal(stepAfter.stepper.value, 0.75);
    await unchanged(stepAfter, "ignored step is not retried");
  } catch (error) {
    primaryFailed = true;
    primaryFailure = error;
    evidence.cases.push({
      primaryFailure: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  }

  try {
    await foreign.close();
  } catch (error) {
    cleanupFailures.push(
      new Error(`foreign client cleanup failed: ${String(error)}`, {
        cause: error,
      }),
    );
  }
  evidence.cases.push({ foreignStderr });
  if (fixture) {
    try {
      fixture.kill();
      const exited = await Promise.race([
        fixture.exited.then(() => true),
        sleep(5000).then(() => false),
      ]);
      if (!exited) {
        cleanupFailures.push(new Error("owned slider fixture did not exit"));
      }
    } catch (error) {
      cleanupFailures.push(
        new Error(`slider fixture cleanup failed: ${String(error)}`, {
          cause: error,
        }),
      );
    }
  }

  if (cleanupFailures.length > 0) {
    evidence.cases.push({
      cleanupFailures: cleanupFailures.map((error) => ({
        message: error.message,
        stack: error.stack,
      })),
    });
    if (primaryFailed) {
      throw new AggregateError(
        [primaryFailure, ...cleanupFailures],
        `numeric slider safety failed: ${String(primaryFailure)}; cleanup also failed`,
        { cause: primaryFailure },
      );
    }
    throw new AggregateError(cleanupFailures, "numeric slider cleanup failed");
  }
  if (primaryFailed) throw primaryFailure;
}
