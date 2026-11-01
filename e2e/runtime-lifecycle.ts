// Failure inventory, before implementation: a cell runs in a Node/Bun child or reports
// another process's identity; reset replaces the MCP server instead of its isolate; globals
// leak across sessions; turn_ended discards a live binding; a reset leaves the active cell or
// an admitted queued cell able to write later; resetting one connection invalidates a peer;
// disconnect detaches an executing isolate/timer; fresh work is rejected or reuses stale state;
// a fake process name is trusted without independent OS/transport readback; a queued request
// is mistakenly treated as invalidated without a terminal refusal; cleanup leaks owned work.
// Public Rust MCP only, in the existing VM. Files and process observations belong to this suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";

type Reply = Awaited<ReturnType<Client["callTool"]>>;
type Identity = {
  pid: number;
  ppid: number;
  executable: string;
  node: string | null;
  quickjs: string | null;
};
type Outcome = { result: Reply } | { error: string };
const contents = (result: Reply) =>
  result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
const text = (result: Reply) => contents(result).join("\n");
const settle = (request: Promise<Reply>): Promise<Outcome> =>
  request.then(
    (result) => ({ result }),
    (error: unknown) => ({ error: String(error) }),
  );

async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function present(path: string) {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function osProcess(pid: number) {
  const row = execFileSync(
    "/bin/ps",
    ["-p", String(pid), "-o", "ppid=,comm="],
    {
      encoding: "utf8",
    },
  ).trim();
  const match = /^(\d+)\s+(.+)$/.exec(row);
  assert(match, `OS process identity for ${pid}: ${row}`);
  return { pid, ppid: Number(match[1]), executable: match[2] as string };
}

function children(pid: number) {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .flatMap((row) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row);
      return match && Number(match[2]) === pid
        ? [{ pid: Number(match[1]), command: match[3] as string }]
        : [];
    });
}

function assertInvalidated(outcome: Outcome, label: string) {
  if ("error" in outcome) {
    assert.match(outcome.error, /cancel|reset|generation/i, label);
  } else {
    assert.equal(
      outcome.result.isError,
      true,
      `${label}: ${text(outcome.result)}`,
    );
    assert.match(text(outcome.result), /cancel|reset|generation/i, label);
  }
}

export async function verifyRuntimeLifecycle(options: {
  client: Client;
  transport: StdioClientTransport;
  env: Record<string, string>;
  root: string;
  directory: string;
  results: unknown[];
}) {
  const { client, transport, env, root, directory, results } = options;
  const mainPid = transport.pid;
  assert(mainPid, "production MCP transport exposes its process ID");
  const evidence: { steps: unknown[] } = { steps: [] };
  results.push({ runtimeLifecycle: evidence });
  const run = async (owner: Client, label: string, code: string) => {
    const result = await owner.callTool({
      name: "js",
      arguments: { code, timeout_ms: 5000 },
    });
    evidence.steps.push({ label, code, result });
    assert.notEqual(result.isError, true, `${label}: ${text(result)}`);
    return result;
  };
  const inspect = async (owner: Client, label: string): Promise<Identity> => {
    const result = await run(
      owner,
      label,
      "nodeRepl.write(JSON.stringify({pid:process.pid,ppid:process.ppid,executable:process.execPath,node:process.versions.node??null,quickjs:process.versions.quickjs??null}))",
    );
    const line = contents(result).find((value) => value.startsWith('{"pid":'));
    assert(line, `${label}: evaluator returned process identity`);
    return JSON.parse(line) as Identity;
  };
  const verifyIdentity = (identity: Identity, pid: number) => {
    const observed = osProcess(pid);
    assert.equal(
      identity.pid,
      pid,
      "evaluator PID matches independently owned MCP process",
    );
    assert.equal(
      identity.ppid,
      observed.ppid,
      "OS independently confirms process parent",
    );
    assert.equal(basename(identity.executable), "mcu-server");
    assert.equal(basename(observed.executable), "mcu-server");
    assert.equal(identity.node, null, "no Node evaluator runtime");
    assert.match(identity.quickjs ?? "", /^rquickjs-/);
    const childProcesses = children(pid);
    assert(
      !childProcesses.some((child) =>
        /(?:^|\/)node(?:\s|$)|(?:^|\/)bun(?:\s|$)|repl-worker\.js|service-worker\.js/.test(
          child.command,
        ),
      ),
      "MCP process does not create legacy evaluator/service workers",
    );
    evidence.steps.push({ observed, identity, children: childProcesses });
  };
  const workerIdentity = () => {
    // `mcu status` is a read-only lifecycle query; it does not launch the worker.
    const launch = productLaunch(root, "cli", env);
    const report = JSON.parse(
      execFileSync(launch.command, ["status", "--json"], {
        env: launch.env,
        encoding: "utf8",
        timeout: 5000,
      }),
    ) as {
      ok?: boolean;
      data?: {
        pid?: number;
        instanceId?: string;
        buildId?: string;
        ready?: boolean;
      };
    };
    assert.equal(report.ok, true, "worker status is reachable");
    assert(
      report.data?.pid &&
        report.data.instanceId &&
        report.data.buildId &&
        report.data.ready,
      "worker reports an actual ready process, build and instance identity",
    );
    assert.notEqual(
      report.data.pid,
      mainPid,
      "worker and MCP evaluator are separate processes",
    );
    const identity = {
      pid: report.data.pid,
      instanceId: report.data.instanceId,
      buildId: report.data.buildId,
    };
    evidence.steps.push({
      label: "worker identity",
      identity,
      observed: osProcess(identity.pid),
    });
    return identity;
  };

  const mainBefore = await inspect(client, "main identity before reset");
  verifyIdentity(mainBefore, mainPid);
  const workerBefore = workerIdentity();
  await run(
    client,
    "main binding",
    'var runtimeLifecycleMain = "main-owned"; nodeRepl.write(runtimeLifecycleMain)',
  );
  const peer = new Client({ name: "runtime-lifecycle-peer", version: "1" });
  const peerTransport = new StdioClientTransport({
    ...productLaunch(root, "mcp", env),
    stderr: "pipe",
  });
  let peerStderr = "";
  peerTransport.stderr?.on("data", (chunk) => {
    peerStderr += String(chunk).slice(0, Math.max(0, 8192 - peerStderr.length));
  });
  let peerClosed = false;
  try {
    await peer.connect(peerTransport);
    const peerPid = peerTransport.pid;
    assert(
      peerPid && peerPid !== mainPid,
      "each direct MCP connection owns a separate process",
    );
    const peerBefore = await inspect(peer, "peer identity");
    verifyIdentity(peerBefore, peerPid);
    const isolated = await run(
      peer,
      "peer isolation",
      "nodeRepl.write(typeof runtimeLifecycleMain)",
    );
    assert(
      contents(isolated).includes("undefined"),
      "a new session cannot read the main binding",
    );
    await run(
      peer,
      "peer binding",
      'var runtimeLifecyclePeer = "peer-owned"; nodeRepl.write(runtimeLifecyclePeer)',
    );
    const turn = await client.callTool({ name: "turn_ended", arguments: {} });
    evidence.steps.push({ label: "turn ended", result: turn });
    assert.notEqual(turn.isError, true, text(turn));
    const preserved = await run(
      client,
      "binding survives turn end",
      "nodeRepl.write(runtimeLifecycleMain)",
    );
    assert(contents(preserved).includes("main-owned"));

    const started = resolve(directory, "runtime-reset-started");
    const activeForbidden = resolve(
      directory,
      "runtime-reset-active-forbidden",
    );
    const queuedForbidden = resolve(
      directory,
      "runtime-reset-queued-forbidden",
    );
    let activeFinished = false;
    const active = settle(
      client.callTool({
        name: "js",
        arguments: {
          code: `require('fs').writeFileSync(${JSON.stringify(started)},'started'); await new Promise(r=>setTimeout(r,3500)); require('fs').writeFileSync(${JSON.stringify(activeForbidden)},'forbidden')`,
          timeout_ms: 5000,
        },
      }),
    ).then((outcome) => {
      activeFinished = true;
      return outcome;
    });
    await until(
      () => present(started),
      "active cell's independent start marker",
    );
    const peerDuring = await run(
      peer,
      "peer runs during active main cell",
      "nodeRepl.write(runtimeLifecyclePeer)",
    );
    assert(contents(peerDuring).includes("peer-owned"));
    assert.equal(
      activeFinished,
      false,
      "peer work completes while the main cell is active",
    );
    const queued = settle(
      client.callTool({
        name: "js",
        arguments: {
          code: `require('fs').writeFileSync(${JSON.stringify(queuedForbidden)},'forbidden')`,
          timeout_ms: 5000,
        },
      }),
    );
    // MCP messages are sent in order. The catalog response confirms the server has read the
    // queued request before this barrier; allow its JS handler a scheduling turn to enqueue.
    const barrier = await client.listTools();
    assert(barrier.tools.some((tool) => tool.name === "js_reset"));
    evidence.steps.push({
      label: "queue admission barrier",
      tools: barrier.tools.length,
    });
    await sleep(150);
    assert.equal(
      activeFinished,
      false,
      "reset happens before the active timer expires",
    );
    const reset = await client.callTool({ name: "js_reset", arguments: {} });
    evidence.steps.push({ label: "reset", result: reset });
    assert.notEqual(reset.isError, true, text(reset));
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    evidence.steps.push({
      label: "reset invalidated cells",
      activeResult,
      queuedResult,
    });
    assertInvalidated(activeResult, "active cell was invalidated");
    assertInvalidated(queuedResult, "queued cell was invalidated");
    await sleep(3600);
    assert.equal(
      await present(activeForbidden),
      false,
      "reset stops the old active cell's later effect",
    );
    assert.equal(
      await present(queuedForbidden),
      false,
      "reset stops the queued cell's effect",
    );
    const fresh = await run(
      client,
      "fresh isolate",
      "nodeRepl.write(JSON.stringify({pid:process.pid,old:typeof runtimeLifecycleMain}))",
    );
    const freshText = contents(fresh).find((value) =>
      value.startsWith('{"pid":'),
    );
    assert(freshText, "fresh evaluator reports state");
    assert.deepEqual(JSON.parse(freshText), { pid: mainPid, old: "undefined" });
    verifyIdentity(await inspect(client, "main identity after reset"), mainPid);
    assert.deepEqual(
      workerIdentity(),
      workerBefore,
      "reset preserves the shared native worker",
    );
    const nativeAfterReset = await run(
      client,
      "native service after reset",
      "var runtimeNativeApps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify({array:Array.isArray(runtimeNativeApps)}))",
    );
    assert(
      contents(nativeAfterReset).includes('{"array":true}'),
      "fresh isolate can reach native service",
    );
    const peerAfterReset = await run(
      peer,
      "peer survives main reset",
      "nodeRepl.write(runtimeLifecyclePeer)",
    );
    assert(contents(peerAfterReset).includes("peer-owned"));

    const disconnectStarted = resolve(directory, "runtime-disconnect-started");
    const disconnectForbidden = resolve(
      directory,
      "runtime-disconnect-forbidden",
    );
    const disconnecting = settle(
      peer.callTool({
        name: "js",
        arguments: {
          code: `require('fs').writeFileSync(${JSON.stringify(disconnectStarted)},'started'); await new Promise(r=>setTimeout(r,1200)); require('fs').writeFileSync(${JSON.stringify(disconnectForbidden)},'forbidden')`,
          timeout_ms: 5000,
        },
      }),
    );
    await until(
      () => present(disconnectStarted),
      "disconnect cell start marker",
    );
    await peer.close();
    peerClosed = true;
    const disconnected = await disconnecting;
    evidence.steps.push({ label: "peer disconnect", peerPid, disconnected });
    await sleep(1300);
    assert.equal(
      await present(disconnectForbidden),
      false,
      "closed connection cannot run a late timer effect",
    );
    assert.throws(
      () => process.kill(peerPid, 0),
      { code: "ESRCH" },
      "closed peer MCP process exits",
    );
    const mainAlive = await run(
      client,
      "main survives peer close",
      'nodeRepl.write("main-still-usable")',
    );
    assert(contents(mainAlive).includes("main-still-usable"));
    verifyIdentity(
      await inspect(client, "main identity after peer close"),
      mainPid,
    );
    assert.deepEqual(
      workerIdentity(),
      workerBefore,
      "peer close preserves the shared native worker",
    );
  } finally {
    if (!peerClosed) await peer.close().catch(() => {});
    evidence.steps.push({ label: "peer stderr", stderr: peerStderr });
  }
}
