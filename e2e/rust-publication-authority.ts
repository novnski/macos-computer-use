// VM-only: atomic paired publication, exact family revocation, per-cell JS provenance, reset and
// cancellation ordering, and fenced recovery, through a real MCP server and the real engine.
// An independent fixture counter proves each outcome, so a refusal means no input really arrived.
// Failure inventory: see docs/features/rust-publication-authority.md.
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { fixtureSessions } from "./rust-fixture-sessions.js";
import { jsCellOrder } from "./rust-js-cell-order.js";
import { publicationFaultProxy } from "./rust-publication-fault-proxy.js";
import {
  type Envelope,
  publicationRecoveryCases,
} from "./rust-publication-recovery.js";
import { data, eventually, setup } from "./rust-system-lifecycle-helpers.js";
import { socketPath } from "./socket-dir.js";

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

const expected = 15;
const lab = await setup({
  suite: "rust-system-lifecycle-publication-authority",
  expected,
});
const sessions = fixtureSessions(lab);
const launcher = "publication-launcher";
const passed: string[] = [];
const evidence: Record<string, unknown> = {};
let failure: unknown;
let cleanupError: unknown;
const clients: Client[] = [];
let serverErrors = "";
const proxyPath = socketPath("publication-proxy.sock");
// The lab owns a running engine host, so a proxy failure must still close it.
const proxy = await publicationFaultProxy(proxyPath, lab.socket).catch(
  async (error: unknown) => {
    await lab.close();
    throw error;
  },
);
await chmod(proxyPath, 0o600);

const clicks = async () =>
  (
    (await lab.readFixture()) as unknown as {
      compatibilityClicks: number;
    }
  ).compatibilityClicks;
const decode = (result: ToolResult) =>
  (result.structuredContent ??
    JSON.parse(
      result.content.find((item) => item.type === "text")?.text ?? "null",
    )) as Envelope;
const output = (result: ToolResult) =>
  result.content
    .filter((item) => item.type === "text")
    .map((item) => (item as { text: string }).text)
    .join("\n");
async function connect(name: string) {
  const client = new Client({ name, version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(lab.root, "dist/mcu-server"),
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      // js is parked: the default profile no longer publishes it.
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: proxyPath,
      MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "auto",
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => {
    serverErrors = `${serverErrors}${chunk}`.slice(-2000);
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}
const call = (
  client: Client,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) =>
  client.callTool(
    { name, arguments: args },
    { timeout: 60_000, signal },
  ) as Promise<ToolResult>;
function button(envelope: Envelope) {
  const row = envelope.data?.elements?.find(
    (item) =>
      item.role === "AXButton" && item.title === "Compatibility Increment",
  );
  assert.ok(row?.elementId, "the fixture button was not observed");
  return row.elementId;
}
function stale(reply: Envelope, label: string) {
  assert.equal(reply.ok, false, `${label}: ${JSON.stringify(reply)}`);
  assert.equal(reply.error?.code, "stale_observation", label);
}
function unconfirmed(reply: Envelope, label: string) {
  assert.equal(reply.data?.requiresObservation, true, label);
  assert.equal(
    reply.data?.observationPublication?.status,
    "unconfirmed",
    label,
  );
  assert.equal(reply.data?.observationPublication?.replay, false, label);
}
async function settledClicks(count: number, label: string) {
  await eventually(clicks, (value) => value === count, label);
  await Bun.sleep(300);
  assert.equal(await clicks(), count, `${label}: nothing further arrived`);
}
const pass = (name: string) => {
  passed.push(name);
  console.log(`PASS ${name}`);
};

try {
  await sessions.open([launcher]);
  const plan = data<{ observationId: string }>(
    await lab.call(
      { method: "system_read", kind: "launch", bundlePath: lab.bundlePath },
      launcher,
    ),
  );
  const started = data<{ app: { pid: number } | null }>(
    await lab.call(
      {
        method: "system_action",
        observationId: plan.observationId,
        action: "start",
      },
      launcher,
    ),
  );
  const pid = started.app?.pid;
  assert.ok(pid && pid > 0);
  await eventually(
    async () => lab.readFixture().catch(() => null),
    (state) => state?.pid === pid,
    "fixture launched",
  );
  const app = String(pid);
  const client = await connect("publication-main");
  const observe = (
    target: Client = client,
    extra: Record<string, unknown> = {},
  ) =>
    call(target, "macos_observe", {
      app,
      limit: 500,
      max_depth: 24,
      format: "json",
      ...extra,
    });
  const js = (code: string, signal?: AbortSignal) =>
    call(client, "js", { code, timeout_ms: 30_000 }, signal);
  const rawObserve = `await cua.call("native.observe",{app:${JSON.stringify(app)},limit:500,max_depth:24})`;
  const pressCode = (name: string) =>
    `{const id=${name}.observationId;const elementId=${name}.elements.find(e=>e.identifier==="compat.increment").id;` +
    `let code="sent";try{await cua.call("native.action",{operation:"press",observationId:id,elementId});}catch(e){code=e.code;}` +
    `nodeRepl.write(JSON.stringify({id,elementId,code}));}`;
  const pressed = (result: ToolResult) => {
    const match = output(result).match(/\{"id":.*?"code":"[^"]*"\}/);
    assert.ok(match, output(result));
    return JSON.parse(match[0]) as {
      id: string;
      elementId: string;
      code: string;
    };
  };

  // Publishing both IDs in one transaction is what lets stale guidance name the AX look.
  {
    const before = await clicks();
    const first = decode(await observe());
    assert.equal(first.ok, true, JSON.stringify(first.error));
    const pair = decode(await observe(client, { includeScreenshot: true }));
    assert.equal(pair.ok, true, JSON.stringify(pair.error));
    const observationId = pair.data?.observationId;
    const captureId = pair.data?.screenshot?.captureId;
    assert.ok(observationId && captureId);
    assert.notEqual(observationId, captureId);
    const commit = proxy.seen
      .filter((row) => row.method === "observation_published")
      .at(-1);
    assert.equal(commit?.observationId, observationId);
    assert.equal(commit?.captureId, captureId);
    const old = decode(
      await call(client, "macos_click", {
        app,
        observationId: first.data?.observationId,
        elementId: button(first),
      }),
    );
    stale(old, "the replaced look is refused");
    assert.ok(
      old.error?.message?.includes(observationId),
      "stale guidance names the published AX look",
    );
    await settledClicks(before, "no input from the stale ID");
    evidence.pair = { commit, staleMessage: old.error?.message };
    pass(
      "a pair publishes both IDs in one commit and guidance names the AX look",
    );

    // Either alias spends both, and spending the AX ID leaves the capture unusable.
    const used = decode(
      await call(client, "macos_click", {
        app,
        observationId,
        elementId: button(pair),
      }),
    );
    assert.equal(used.ok, true, JSON.stringify(used.error));
    await settledClicks(before + 1, "one click from the AX alias");
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId: captureId,
          x: 5,
          y: 5,
        }),
      ),
      "the capture alias died with its family",
    );
    await settledClicks(before + 1, "no input from the spent capture alias");
    pass("using either alias retires both");
  }

  // The engine never saw the commit. The result must say so and the IDs must be dead.
  for (const fault of ["drop-request", "drop-reply"] as const) {
    const before = await clicks();
    proxy.fail("observation_published", fault, 1);
    const read = decode(await observe(client, { includeScreenshot: true }));
    proxy.clear();
    unconfirmed(read, `${fault}: result reports the lost commit`);
    const observationId = read.data?.observationId;
    const captureId = read.data?.screenshot?.captureId;
    assert.ok(observationId && captureId);
    await eventually(
      async () => proxy.abandoned(observationId).length,
      (count) => count > 0,
      `${fault}: family abandoned`,
    );
    assert.ok(
      proxy.abandoned(observationId)[0]?.observationIds?.includes(captureId),
    );
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId,
          elementId: button(read),
        }),
      ),
      `${fault}: AX ID revoked`,
    );
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId: captureId,
          x: 5,
          y: 5,
        }),
      ),
      `${fault}: capture ID revoked`,
    );
    await settledClicks(before, `${fault}: no input from revoked IDs`);
    pass(`a ${fault} commit revokes exactly that family`);
  }

  // Input already happened, so the outcome stands, is not replayed and grants no new authority.
  {
    const before = await clicks();
    const look = decode(await observe());
    proxy.fail("action_contract", "corrupt-screenshot", 1);
    const raw = await call(client, "macos_click", {
      app,
      observationId: look.data?.observationId,
      elementId: button(look),
      includeScreenshot: true,
    });
    proxy.clear();
    const acted = decode(raw);
    assert.equal(acted.data?.dispatched, true, "the real outcome is preserved");
    unconfirmed(acted, "the lost image is reported");
    assert.match(output(raw), /never replay|do not replay/i);
    await settledClicks(before + 1, "exactly one click despite the lost image");
    const successor = acted.data?.observationId;
    if (successor) {
      assert.equal(proxy.abandoned(successor).length > 0, true);
      stale(
        decode(
          await call(client, "macos_click", {
            app,
            observationId: successor,
            elementId: button(look),
          }),
        ),
        "the undelivered successor is dead",
      );
      await settledClicks(
        before + 1,
        "no input from the undelivered successor",
      );
    }
    evidence.lostImage = { successor, dispatched: acted.data?.dispatched };
    pass("a lost action image keeps the outcome and revokes the successor");
  }

  // Revocation itself fails: fence this session's input until a retry is confirmed.
  {
    const before = await clicks();
    proxy.fail("observation_abandon", "drop-request");
    proxy.fail("observation_published", "drop-request", 1);
    const lost = decode(await observe(client, { includeScreenshot: true }));
    unconfirmed(lost, "the lost commit is reported");
    const leaked = lost.data?.observationId;
    assert.ok(leaked);
    const fresh = decode(await observe());
    assert.equal(fresh.ok, true, "reads are not fenced");
    const fenced = decode(
      await call(client, "macos_click", {
        app,
        observationId: fresh.data?.observationId,
        elementId: button(fresh),
      }),
    );
    assert.equal(fenced.ok, false);
    assert.equal(fenced.error?.code, "observation_required");
    assert.match(fenced.error?.message ?? "", /Nothing was sent/);
    await settledClicks(before, "fenced input never arrived");
    const other = await connect("publication-other");
    const otherLook = decode(await observe(other));
    const otherClick = decode(
      await call(other, "macos_click", {
        app,
        observationId: otherLook.data?.observationId,
        elementId: button(otherLook),
      }),
    );
    assert.equal(otherClick.ok, true, "another session is not fenced");
    await settledClicks(before + 1, "the other session's single click");
    proxy.clear();
    const recovered = decode(await observe());
    const click = decode(
      await call(client, "macos_click", {
        app,
        observationId: recovered.data?.observationId,
        elementId: button(recovered),
      }),
    );
    assert.equal(click.ok, true, JSON.stringify(click.error));
    assert.ok(
      proxy.abandoned(leaked).length > 0,
      "the retry revoked the family",
    );
    await settledClicks(before + 2, "recovered input arrived once");
    pass("a failed revoke fences only this session until a retry is confirmed");
  }

  // A script cannot keep authority from a failed cell, even in a global.
  {
    const before = await clicks();
    const failed = await js(
      `globalThis.leak=${rawObserve};throw new Error("failed-after-read");`,
    );
    assert.equal(failed.isError, true);
    const attempt = pressed(await js(pressCode("leak")));
    assert.equal(attempt.code, "stale_observation");
    assert.ok(
      proxy.abandoned(attempt.id).length > 0,
      "the failed cell's ID was revoked",
    );
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId: attempt.id,
          elementId: attempt.elementId,
        }),
      ),
      "a direct tool cannot use it either",
    );
    await settledClicks(before, "no input from a failed cell's ID");

    // A system authority from a failed cell goes through its own exact revoke.
    const mark = proxy.issued.length;
    const failedSystem = await js(
      `await cua.call("native.system.read",{kind:"app",target:{kind:"pid",pid:${pid}}});throw new Error("failed-after-system-read");`,
    );
    assert.equal(failedSystem.isError, true);
    const system = proxy.issued
      .slice(mark)
      .find((row) => row.method === "system_read");
    assert.ok(system, "the failed cell made a real system read");
    assert.ok(
      proxy.seen.some(
        (row) =>
          row.method === "system_authority_revoke" &&
          row.observationId === system.observationId,
      ),
      "the system ID was revoked",
    );
    assert.equal(
      proxy.abandoned(system.observationId).length,
      0,
      "not sent to the AX store",
    );
    pass("a failed cell's IDs die in JS and in direct tools");

    // The queued cell starts as soon as the failed one ends, before its cleanup can finish.
    const [, racing] = await Promise.all([
      js(`globalThis.raced=${rawObserve};throw new Error("failed-queued");`),
      js(pressCode("raced")),
    ]);
    assert.equal(pressed(racing).code, "stale_observation");
    await settledClicks(before, "no input from the queued cell");

    // An accepted cell keeps its authority across a later failed cell.
    const kept = await js(`globalThis.keep=${rawObserve};void 0;`);
    assert.notEqual(kept.isError, true, output(kept));
    const later = await js(`throw new Error("failed-with-no-read");`);
    assert.equal(later.isError, true);
    assert.equal(pressed(await js(pressCode("keep"))).code, "sent");
    await settledClicks(before + 1, "the accepted ID worked once");
    pass(
      "a queued cell is refused while an accepted cell's ID survives a later failure",
    );
  }

  // The failed-queued case above depends on request order; prove that order directly.
  await jsCellOrder({ js, output, pass, evidence });

  // Reset and cancellation report only after the running cell's IDs are retired.
  for (const stop of ["reset", "cancel"] as const) {
    const before = await clicks();
    const mark = proxy.issued.length;
    const abort = new AbortController();
    const running = js(
      `globalThis.held=${rawObserve};await new Promise(r=>setTimeout(r,25000));`,
      abort.signal,
    ).catch((error: unknown) => error);
    const issued = await eventually(
      async () =>
        proxy.issued.slice(mark).find((row) => row.method === "observe"),
      (row) => row !== undefined,
      `${stop}: the cell read`,
    );
    assert.ok(issued);
    const elementId = issued.elements.find(
      (row) => row.identifier === "compat.increment",
    )?.id;
    assert.ok(elementId);
    if (stop === "reset") {
      const reset = await call(client, "js_reset", {});
      assert.notEqual(reset.isError, true, output(reset));
      assert.ok(
        proxy.abandoned(issued.observationId).length > 0,
        "reset reported completion only after the cell's ID was retired",
      );
    } else {
      abort.abort();
      await eventually(
        async () => proxy.abandoned(issued.observationId).length,
        (count) => count > 0,
        "the cancelled cell's ID was retired",
      );
    }
    await running;
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId: issued.observationId,
          elementId,
        }),
      ),
      `${stop}: the ID is dead`,
    );
    await settledClicks(before, `${stop}: no input`);
    pass(`${stop} retires the running cell's IDs`);
  }

  await publicationRecoveryCases({
    app,
    client,
    proxy,
    rawObserve,
    evidence,
    js,
    call,
    observe,
    connect,
    decode,
    output,
    pressed,
    button,
    stale,
    clicks,
    settledClicks,
    pass,
  });
} catch (error) {
  failure = error;
} finally {
  for (const client of clients) {
    try {
      await client.close();
    } catch (error) {
      cleanupError ??= error;
    }
  }
  try {
    await proxy.close();
  } catch (error) {
    cleanupError ??= error;
  }
  try {
    await sessions.close();
  } catch (error) {
    cleanupError ??= error;
  }
  try {
    await lab.close();
  } catch (error) {
    cleanupError ??= error;
  }
  await writeFile(
    resolve(lab.artifact, "summary.json"),
    JSON.stringify(
      {
        suite: "rust-publication-authority",
        passed,
        expected,
        ok: !failure && !cleanupError && passed.length === expected,
        error: failure === undefined ? null : String(failure),
        cleanupError: cleanupError === undefined ? null : String(cleanupError),
        evidence,
        serverErrors,
        wire: proxy.seen,
      },
      null,
      2,
    ),
  );
}
if (failure) throw failure;
if (cleanupError) throw cleanupError;
assert.equal(passed.length, expected);
console.log(
  `PASS rust-publication-authority ${passed.length}; artifact ${lab.artifact}`,
);
