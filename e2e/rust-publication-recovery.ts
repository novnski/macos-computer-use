import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { publicationFaultProxy } from "./rust-publication-fault-proxy.js";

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
  evidence: Record<string, unknown>;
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
  button: (envelope: Envelope) => string;
  clicks: () => Promise<number>;
  settledClicks: (count: number, label: string) => Promise<void>;
  pass: (name: string) => void;
};

export async function publicationRecoveryCases(context: RecoveryContext) {
  const {
    app,
    client,
    proxy,
    evidence,
    call,
    observe,
    connect,
    decode,
    button,
    clicks,
    settledClicks,
    pass,
  } = context;
  const overflow = await connect("publication-overflow");
  const before = await clicks();
  const issued = new Set<string>();
  // Lose both the publication and its revoke. Each read adds a distinct pending
  // observation; the 257th crosses the native session fence's 256-ID bound.
  proxy.fail("observation_published", "drop-request");
  proxy.fail("observation_abandon", "drop-request");
  try {
    for (let index = 0; index < 257; index++) {
      const read = decode(await observe(overflow, { limit: 1, max_depth: 1 }));
      assert.equal(read.data?.observationPublication?.status, "unconfirmed");
      assert.ok(read.data.observationId);
      issued.add(read.data.observationId);
    }
  } finally {
    proxy.clear();
  }
  assert.equal(issued.size, 257, "all 257 native reads acquired distinct IDs");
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
  assert.ok(
    [...issued].every((id) => proxy.abandoned(id).length > 0),
    "the fence stays closed after the revoke for every pending ID was forwarded",
  );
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
  evidence.fenceOverflow = { reads: issued.size };
  pass("a fence past 256 pending revokes stays closed for its session only");
}
