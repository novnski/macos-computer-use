import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { assertUserFocusKept, type frontmostApp } from "./focus-guard.js";
import { dropMutationReply } from "./rust-distribution-disconnect.js";
import { socketPath } from "./socket-dir.js";

type FixtureState = {
  pid: number;
  active: boolean;
  prefilled: string;
  secureUnchanged: boolean;
};

// Production expectations are handwritten; no schema or generated binding supplies the oracle.
export async function productionPaths(context: {
  root: string;
  artifact: string;
  privateDirectory: string;
  readState: () => Promise<FixtureState>;
  eventually: (
    test: (state: FixtureState) => boolean,
    label: string,
  ) => Promise<FixtureState>;
  userFront: ReturnType<typeof frontmostApp>;
  refusedSecret: string;
}) {
  const {
    root,
    artifact,
    privateDirectory,
    readState,
    eventually,
    userFront,
    refusedSecret,
  } = context;
  const { stageTestWorker } = await import("./test-worker.js");
  type PublicElement = {
    elementId: string;
    role?: string;
    description?: string;
    value?: string;
    secure: boolean;
  };
  type PublicObservation = { observationId: string; elements: PublicElement[] };
  type Envelope = {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string };
  };
  const evidence: object[] = [];
  const sessions: Client[] = [];
  let stderr = "";
  const app = String((await readState()).pid);
  const control = socketPath("c4-public.sock");
  const stagedApp = await stageTestWorker(root).catch(
    async (error: unknown) => {
      await writeFile(
        resolve(artifact, "public-result.json"),
        JSON.stringify({
          outcome: "failed",
          phase: "staging",
          error: String(error),
        }),
      );
      throw error;
    },
  );
  const env = {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: stagedApp,
    MACOS_COMPUTER_USE_SOCKET_PATH: control,
    MACOS_COMPUTER_USE_WORKFLOW_DIR: resolve(privateDirectory, "workflows"),
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_TRACE_FILE: resolve(
      privateDirectory,
      "public-trace.jsonl",
    ),
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  };
  let outcome = "failed";
  let failure: unknown;
  let cleaned = false;
  const workflow = `c4-set-value-${Date.now()}`;
  async function connect() {
    const session = new Client({ name: "c4-public-set-value", version: "1" });
    sessions.push(session);
    const transport = new StdioClientTransport({
      ...productLaunch(root, "mcp", env),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    await session.connect(transport);
    return session;
  }
  async function raw(
    session: Client,
    name: string,
    args: Record<string, unknown>,
  ) {
    const reply = await session.callTool(
      { name, arguments: args },
      { timeout: 30_000 },
    );
    evidence.push({ name, args, reply });
    await writeFile(
      resolve(privateDirectory, "public-transcript.json"),
      JSON.stringify(evidence),
    );
    return reply;
  }
  async function call(
    session: Client,
    name: string,
    args: Record<string, unknown>,
    ok = true,
  ) {
    const reply = await raw(session, name, args);
    const body = (reply.structuredContent ??
      JSON.parse(
        reply.content.find((part) => part.type === "text")?.text ?? "null",
      )) as Envelope;
    assert.equal(body.ok, ok, `${name}: ${JSON.stringify(body.error)}`);
    return body;
  }
  async function observe(session: Client) {
    return (
      await call(session, "macos_observe", { app, limit: 300, max_depth: 12 })
    ).data as PublicObservation;
  }
  function field(observed: PublicObservation, label = "Prefilled field") {
    const found = observed.elements.find((row) => row.description === label);
    assert.ok(found, `fixture field ${label}`);
    return found;
  }
  async function unchanged(expected: string) {
    const state = await readState();
    assert.equal(state.prefilled, expected);
    assert.equal(state.secureUnchanged, true);
    assert.equal(state.active, false);
  }
  async function landed(expected: string) {
    await eventually(
      (state) => state.prefilled === expected,
      "production fixture readback",
    );
    await unchanged(expected);
  }
  async function set(session: Client, text: string) {
    const observed = await observe(session);
    await call(session, "macos_set_value", {
      observationId: observed.observationId,
      elementId: field(observed).elementId,
      text,
    });
    await landed(text);
  }
  async function cli(args: string[], overrides: Record<string, string> = {}) {
    const selected = productLaunch(root, "cli", { ...env, ...overrides });
    const child = Bun.spawn(
      [selected.command, ...selected.args, args[0], "--json", ...args.slice(1)],
      { cwd: root, env: selected.env, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const result = { args, exit, stdout, stderr };
    evidence.push(result);
    return result;
  }
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (sessions[0]) {
      await raw(sessions[0], "macos_workflow", { action: "cancel" }).catch(
        () => {},
      );
      await raw(sessions[0], "macos_workflow", {
        action: "delete",
        name: workflow,
      }).catch(() => {});
    }
    await Promise.all(
      sessions.map((session) => session.close().catch(() => {})),
    );
  }
  try {
    const session = await connect();
    const other = await connect();
    const tools = (await session.listTools()).tools.map((tool) => tool.name);
    assert.ok(tools.includes("macos_set_value"));
    assert.ok(
      !tools.includes("mcu_rust_set_value"),
      "public acceptance must not use probe routing",
    );
    await set(session, "C4 public Ω🙂\n ");
    let observed = await observe(session);
    let expected = (await readState()).prefilled;
    const valid = {
      observationId: observed.observationId,
      elementId: field(observed).elementId,
      text: "invalid-must-not-land",
    };
    for (const key of ["observationId", "elementId", "text"]) {
      for (const value of [undefined, null, 1, false, {}, []]) {
        const invalid: Record<string, unknown> = { ...valid, [key]: value };
        if (value === undefined) delete invalid[key];
        const refused = await call(session, "macos_set_value", invalid, false);
        assert.equal(refused.error?.code, "invalid_input");
        await unchanged(expected);
      }
    }
    for (const invalid of [
      {
        observation_id: valid.observationId,
        element_id: valid.elementId,
        text: "alias-refused",
      },
      {
        observationId: valid.observationId,
        elementId: valid.elementId,
        value: "alias-refused",
      },
      { ...valid, observationId: "x".repeat(35) },
      { ...valid, observationId: "x".repeat(37) },
      { ...valid, elementId: "" },
      { ...valid, elementId: "x".repeat(21) },
      { ...valid, text: "x".repeat(100001) },
      { ...valid, text: "🙂".repeat(50001) },
      { ...valid, summary: null },
      { ...valid, settleMs: null },
    ]) {
      await call(session, "macos_set_value", invalid, false);
      await unchanged(expected);
    }
    // Cross-session refusal and structural refusals must not consume the original authority.
    await call(other, "macos_set_value", valid, false);
    await unchanged(expected);
    await call(session, "macos_set_value", {
      ...valid,
      text: "C4 extras stripped",
      ignored: 1,
      settleMs: 0,
      expect: {
        elementId: valid.elementId,
        value: "C4 extras stripped",
        exact: true,
        ignored: 1,
      },
    });
    await landed("C4 extras stripped");
    await call(session, "macos_set_value", valid, false);
    await unchanged("C4 extras stripped");
    observed = await observe(session);
    const authority = {
      observationId: observed.observationId,
      elementId: field(observed).elementId,
    };
    assert.equal(field(observed, "Secret field").value, "[REDACTED]");
    const unsupported = observed.elements.find(
      (row) => row.role === "AXButton",
    );
    assert.ok(unsupported, "fixture non-text control");
    await call(
      session,
      "macos_set_value",
      {
        ...authority,
        elementId: unsupported.elementId,
        text: "unsupported-must-not-land",
      },
      false,
    );
    await unchanged("C4 extras stripped");
    await call(
      session,
      "macos_set_value",
      {
        ...authority,
        elementId: field(observed, "Secret field").elementId,
        text: refusedSecret,
      },
      false,
    );
    await unchanged("C4 extras stripped");
    const fullEffect = await call(session, "macos_set_value", {
      ...authority,
      text: "C4 secure refusal kept authority",
      effect: "full",
    });
    await landed("C4 secure refusal kept authority");
    const effect = fullEffect.data?.effect as
      | {
          summary?: string;
          details?: {
            changes?: {
              values?: { elementId?: string; from?: string; to?: string }[];
            };
          };
        }
      | undefined;
    assert.ok(
      effect?.details?.changes?.values?.some(
        (change) =>
          change.elementId === authority.elementId &&
          change.from === "C4 extras stripped" &&
          change.to === "C4 secure refusal kept authority",
      ),
    );
    const effectText = JSON.stringify(effect ?? {}) ?? "";
    assert.ok(
      !effectText.includes("hunter2") && !effectText.includes(refusedSecret),
    );
    assert.ok(
      !effect?.details?.changes?.values?.some(
        (change) =>
          change.elementId === field(observed, "Secret field").elementId,
      ),
    );
    for (const value of ["", "x".repeat(100000), "🙂".repeat(50000)])
      await set(session, value);

    const js = async (code: string) => {
      const reply = await raw(session, "js", { code, timeout_ms: 30_000 });
      assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
    };
    await js(
      `var c4app=await cua.getApp(${JSON.stringify(app)}); var c4ref=async label=>{var state=await c4app.getAXState({emit:false,disableDiffing:true});var line=state.split("\\n").find(row=>row.includes('description='+JSON.stringify(label)));if(!line)throw Error('missing fixture ref');return line.match(/@[^ ]+/)[0];};`,
    );
    for (const [literal, value] of [
      ["12.5", "12.5"],
      ["0", "0"],
      ["-0", "0"],
      ['""', ""],
      ['"🙂".repeat(50001)', "🙂".repeat(50001)],
    ]) {
      await js(
        `await c4app.setValue(await c4ref("Prefilled field"),${literal});nodeRepl.write("set-value-complete");`,
      );
      await landed(value);
    }
    expected = (await readState()).prefilled;
    for (const value of [
      "undefined",
      "null",
      "true",
      "{}",
      "[]",
      "1n",
      "NaN",
      "Infinity",
      "-Infinity",
    ]) {
      await js(
        `var rejected=false;var ref=await c4ref("Prefilled field");try{await c4app.setValue(ref,${value});}catch(error){rejected=true;}if(!rejected)throw Error("invalid value accepted");nodeRepl.write("invalid value refused");`,
      );
      await unchanged(expected);
    }
    for (const options of ["null", "{unknown:1}"]) {
      await js(
        `var rejected=false;var ref=await c4ref("Prefilled field");try{await c4app.setValue(ref,"option-must-not-land",${options});}catch(error){rejected=true;}if(!rejected)throw Error("invalid options accepted");`,
      );
      await unchanged(expected);
    }
    await js(
      'var rejected=false;var ref=await c4ref("Secret field");try{await c4app.setValue(ref,"must-not-land");}catch(error){rejected=true;}if(!rejected)throw Error("secure value accepted");',
    );
    await unchanged(expected);
    await js(
      'var old=await c4ref("Prefilled field");await c4app.setValue(old,"C4 JS fresh");await c4app.getAXState({emit:false});var rejected=false;try{await c4app.setValue(old,"stale-must-not-land");}catch(error){rejected=true;}if(!rejected)throw Error("stale qualified ref accepted");',
    );
    await landed("C4 JS fresh");

    for (const value of ["C4 CLI Ω🙂", "", "null", "123", "🙂".repeat(50001)]) {
      const result = await cli([
        "set",
        app,
        "--description",
        "Prefilled field",
        "--",
        value,
      ]);
      assert.equal(result.exit, 0, result.stdout);
      await landed(value);
    }
    expected = (await readState()).prefilled;
    for (const args of [
      ["set", app],
      ["set", app, "a", "b"],
      ["set", app, "a", "--unknown"],
      ["set", app, "a", "--foreground"],
      ["set", app, "a", "--element", "1"],
    ]) {
      assert.equal((await cli(args)).exit, 64);
      await unchanged(expected);
    }
    for (const label of ["Secret field", "not-a-field"]) {
      assert.equal(
        (await cli(["set", app, "cli-must-not-land", "--description", label]))
          .exit,
        1,
      );
      await unchanged(expected);
    }
    assert.equal(
      (
        await cli([
          "set",
          app,
          "ambiguous-must-not-land",
          "--role",
          "textField",
        ])
      ).exit,
      1,
    );
    await unchanged(expected);
    observed = await observe(session);
    const batch = {
      app,
      observationId: observed.observationId,
      steps: [
        {
          type: "set_value",
          elementId: field(observed).elementId,
          text: "C4 batch",
        },
      ],
    };
    await call(
      session,
      "macos_batch",
      { ...batch, steps: [{ ...batch.steps[0], unknown: 1 }] },
      false,
    );
    await unchanged(expected);
    await call(
      session,
      "macos_batch",
      { ...batch, steps: [{ ...batch.steps[0], text: null }] },
      false,
    );
    await unchanged(expected);
    await call(session, "macos_batch", batch);
    await landed("C4 batch");
    observed = await observe(session);
    const stopped = await call(
      session,
      "macos_batch",
      {
        app,
        observationId: observed.observationId,
        steps: [
          {
            type: "set_value",
            elementId: field(observed).elementId,
            text: "C4 batch prefix",
          },
          {
            type: "set_value",
            elementId: field(observed, "Secret field").elementId,
            text: refusedSecret,
          },
          {
            type: "set_value",
            elementId: field(observed).elementId,
            text: "later-must-not-land",
          },
        ],
      },
      false,
    );
    const steps = stopped.data?.steps as { status: string }[];
    assert.equal(steps[2].status, "not_executed");
    await landed("C4 batch prefix");
    await call(session, "macos_workflow", {
      action: "record",
      name: workflow,
      keepValues: false,
    });
    await set(session, "C4 workflow recorded");
    const saved = (await call(session, "macos_workflow", { action: "stop" }))
      .data;
    assert.equal(saved?.steps, 1);
    const params = saved?.params as Record<string, unknown>;
    const key = Object.keys(params)[0];
    assert.ok(key, "recorded workflow parameter");
    await set(session, "C4 before workflow");
    await call(
      session,
      "macos_workflow",
      { action: "run", name: workflow },
      false,
    );
    await unchanged("C4 before workflow");
    await call(session, "macos_workflow", {
      action: "run",
      name: workflow,
      params: { [key]: "C4 workflow replayed" },
    });
    await landed("C4 workflow replayed");

    const proxyControl = socketPath("c4-loss.sock");
    const proxySocket = `${proxyControl}.engine`;
    const proxy = await dropMutationReply(proxySocket, `${control}.engine`);
    await chmod(proxySocket, 0o600);
    try {
      const lost = await cli(
        [
          "set",
          app,
          "C4 lost reply",
          "--description",
          "Prefilled field",
          "--no-launch",
        ],
        {
          MACOS_COMPUTER_USE_SOCKET_PATH: proxyControl,
          MACOS_COMPUTER_USE_ENGINE_SOCKET: proxySocket,
        },
      );
      assert.equal(lost.exit, 3, lost.stdout);
      assert.equal(JSON.parse(lost.stdout).error.code, "outcome_unknown");
      assert.equal(proxy.receipt.mutationRequests, 1);
      assert.equal(proxy.receipt.droppedReplies, 1);
      assert.deepEqual(proxy.receipt.methods, ["set_value"]);
      await landed("C4 lost reply");
      assert.equal(field(await observe(session)).value, "C4 lost reply");
      evidence.push({
        boundary:
          "one engine mutation request, no replay; AX dispatch count not instrumented",
        receipt: proxy.receipt,
      });
    } finally {
      await proxy.close();
      await rm(proxySocket, { force: true });
    }
    assertUserFocusKept(userFront, "C4 public set-value");
    await cleanup();
    const trace = await import("node:fs/promises").then(({ readFile }) =>
      readFile(env.MACOS_COMPUTER_USE_TRACE_FILE, "utf8"),
    );
    assert.ok(trace.trim().length > 0, "public telemetry evidence exists");
    assert.ok(
      !trace.includes(refusedSecret),
      "public telemetry excludes secure replacement",
    );
    assert.ok(
      !trace.includes("C4 public Ω🙂"),
      "public telemetry excludes replacement",
    );
    outcome = "passed";
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await cleanup();
    const state = await readState().catch(() => undefined);
    await writeFile(
      resolve(artifact, "public-result.json"),
      JSON.stringify({
        outcome,
        runtime: "rust",
        probe: false,
        error: failure instanceof Error ? failure.stack : failure,
        evidence,
        stderr,
        fixture: state && {
          ...state,
          prefilledLength: state.prefilled.length,
          prefilledSha256: createHash("sha256")
            .update(state.prefilled)
            .digest("hex"),
        },
        pending: [
          "deterministic pre-dispatch Stop/cancellation",
          "native AX dispatch counter",
        ],
      }),
    );
  }
}
