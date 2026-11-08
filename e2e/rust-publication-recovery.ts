// Publication cases PR #1 left unreproduced, added by W10: a witness dropped by output shaping
// alone, a reset while a returned cell's commit is held, and fence overflow. They share the main
// suite's server, fault proxy, sessions and fixture counter (e2e/rust-publication-authority.ts).
// Failure inventory: docs/features/rust-publication-authority.md, cases 13-15.
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { publicationFaultProxy } from "./rust-publication-fault-proxy.js";
import { eventually } from "./rust-system-lifecycle-helpers.js";

export type Envelope = {
  ok: boolean;
  error?: { code?: string; message?: string };
  data?: {
    observationId?: string | null;
    requiresObservation?: boolean;
    dispatched?: boolean;
    observationPublication?: { status?: string; replay?: boolean };
    screenshot?: { captureId?: string };
    elements?: { elementId?: string; title?: string; role?: string }[];
  };
};
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
export type RecoveryContext = {
  app: string;
  client: Client;
  proxy: Awaited<ReturnType<typeof publicationFaultProxy>>;
  rawObserve: string;
  evidence: Record<string, unknown>;
  js: (code: string, signal?: AbortSignal) => Promise<ToolResult>;
  call: (
    client: Client,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
  observe: (
    target?: Client,
    extra?: Record<string, unknown>,
  ) => Promise<ToolResult>;
  connect: (name: string) => Promise<Client>;
  decode: (result: ToolResult) => Envelope;
  output: (result: ToolResult) => string;
  pressed: (result: ToolResult) => {
    id: string;
    elementId: string;
    code: string;
  };
  button: (envelope: Envelope) => string;
  stale: (reply: Envelope, label: string) => void;
  clicks: () => Promise<number>;
  settledClicks: (count: number, label: string) => Promise<void>;
  pass: (name: string) => void;
};

export async function publicationRecoveryCases(context: RecoveryContext) {
  const {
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
  } = context;
  // Spends one exact ID in a fresh cell and reports the code; never retried.
  const pressId = (id: string, elementId: string) =>
    `{const id=${JSON.stringify(id)};const elementId=${JSON.stringify(elementId)};` +
    `let code="sent";try{await cua.call("native.action",{operation:"press",observationId:id,elementId});}catch(e){code=e.code;}` +
    `nodeRepl.write(JSON.stringify({id,elementId,code}));}`;
  const increment = (row: {
    elements: { id: string; identifier?: string }[];
  }) => {
    const id = row.elements.find(
      (item) => item.identifier === "compat.increment",
    )?.id;
    assert.ok(id, "the fixture button was in the read");
    return id;
  };

  // Output shaping alone drops an emitted look's witness: no transport fault. The look was never
  // shown in full, so its ID must die instead of staying usable as script-held authority.
  {
    const before = await clicks();
    const mark = proxy.issued.length;
    const shaped = await js(
      `globalThis.shapedApp=await cua.getApp(${JSON.stringify(app)});nodeRepl.write("s".repeat(24570));` +
        `await shapedApp.getAXState({emit:true,disableDiffing:true,limit:500,maxDepth:24});void 0;`,
    );
    assert.notEqual(shaped.isError, true, output(shaped));
    const issued = proxy.issued
      .slice(mark)
      .find((row) => row.method === "observe");
    assert.ok(issued, "the cell made a real read");
    assert.ok(
      proxy.abandoned(issued.observationId).length > 0,
      "the dropped witness revoked the look",
    );
    const attempt = pressed(
      await js(pressId(issued.observationId, increment(issued))),
    );
    assert.equal(attempt.code, "stale_observation", JSON.stringify(attempt));
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId: issued.observationId,
          elementId: increment(issued),
        }),
      ),
      "a direct tool cannot use the dropped look either",
    );
    await settledClicks(before, "no input from a look nobody saw in full");
    evidence.shapedWitness = { issued: issued.observationId, attempt };
    pass("a witness dropped by output shaping alone revokes the look");
  }

  // A reset lands after a cell returned, while its commit is held before the engine applies it.
  // Reset must not report success while that look is alive; afterwards the ID is dead.
  {
    const before = await clicks();
    const mark = proxy.issued.length;
    proxy.fail("observation_published", "hold", 1);
    const returned = js(`globalThis.heldLook=${rawObserve};void 0;`);
    await eventually(
      async () => proxy.held("observation_published"),
      (count) => count === 1,
      "the returned cell's commit is held",
    );
    const issued = proxy.issued
      .slice(mark)
      .find((row) => row.method === "observe");
    assert.ok(issued, "the cell made a real read");
    let resetReplied = false;
    let abandonedAtReset = -1;
    const resetting = call(client, "js_reset", {}).then((reply) => {
      resetReplied = true;
      abandonedAtReset = proxy.abandoned(issued.observationId).length;
      return reply;
    });
    await Bun.sleep(500);
    const repliedBeforeRelease = resetReplied;
    proxy.release("observation_published");
    proxy.clear();
    const reset = await resetting;
    const cell = await returned;
    if (reset.isError) assert.match(output(reset), /reset_unconfirmed/);
    else
      assert.ok(
        abandonedAtReset > 0,
        "reset reported success only after the returned cell's ID was retired",
      );
    await eventually(
      async () => proxy.abandoned(issued.observationId).length,
      (count) => count > 0,
      "the returned cell's ID was retired",
    );
    stale(
      decode(
        await call(client, "macos_click", {
          app,
          observationId: issued.observationId,
          elementId: increment(issued),
        }),
      ),
      "the held commit's ID is dead",
    );
    await settledClicks(before, "no input after the held commit");
    evidence.resetDuringCommit = {
      issued: issued.observationId,
      repliedBeforeRelease,
      abandonedAtReset,
      reset: output(reset),
      cell: output(cell),
    };
    pass("a reset during a returned cell's commit retires its ID first");
  }

  // Past 256 pending revokes the fence stays closed until the session ends, even once every
  // revoke is confirmed. One failed cell with 257 reads crosses it; other sessions are unaffected.
  {
    const overflow = await connect("publication-overflow");
    const before = await clicks();
    const mark = proxy.issued.length;
    const failed = (await overflow.callTool(
      {
        name: "js",
        arguments: {
          code: `for(let i=0;i<257;i++)await cua.call("native.observe",{app:${JSON.stringify(app)},limit:1,max_depth:1});throw new Error("failed-after-257-reads");`,
          timeout_ms: 240_000,
        },
      },
      { timeout: 300_000 },
    )) as ToolResult;
    assert.equal(failed.isError, true, output(failed));
    const reads = proxy.issued
      .slice(mark)
      .filter((row) => row.method === "observe");
    assert.ok(reads.length >= 257, `257 real reads, saw ${reads.length}`);
    assert.ok(
      reads.every((row) => proxy.abandoned(row.observationId).length > 0),
      "every ID of the failed cell was revoked",
    );
    for (const attempt of ["first", "after a pause"]) {
      if (attempt !== "first") await Bun.sleep(500);
      const look = decode(await observe(overflow));
      assert.equal(look.ok, true, "reads are not fenced");
      const fenced = decode(
        await call(overflow, "macos_click", {
          app,
          observationId: look.data?.observationId,
          elementId: button(look),
        }),
      );
      assert.equal(fenced.ok, false, `${attempt}: ${JSON.stringify(fenced)}`);
      assert.equal(fenced.error?.code, "observation_required", attempt);
    }
    await settledClicks(before, "overflowed session input never arrived");
    const mainLook = decode(await observe());
    const mainClick = decode(
      await call(client, "macos_click", {
        app,
        observationId: mainLook.data?.observationId,
        elementId: button(mainLook),
      }),
    );
    assert.equal(mainClick.ok, true, "another session is not fenced");
    await settledClicks(before + 1, "the other session's single click");
    evidence.fenceOverflow = { reads: reads.length };
    pass("a fence past 256 pending revokes stays closed for its session only");
  }
}
