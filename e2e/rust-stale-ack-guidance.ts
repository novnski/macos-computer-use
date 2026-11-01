// Passive, VM-only engine-wire E2E: only a successful publication ACK may expose a replacement.
import assert from "node:assert/strict";
import { type EngineReply, engineCall } from "./rust-late-ax-wire.js";

type Fixture = {
  pid: number;
  count: number;
  events: { name: string; at: number }[];
};
type Observation = {
  observationId: string;
  app: { pid: number };
  elements: unknown[];
};

export async function staleAcknowledgementGuidance(context: {
  socket: string;
  session: string;
  foreignSession: string;
  fixturePid: number;
  observe: (session: string, pid: number) => Promise<Observation>;
  readState: () => Promise<Fixture>;
  receipt: (value: Record<string, unknown>) => Promise<void>;
}) {
  const {
    socket,
    session,
    foreignSession,
    fixturePid,
    observe,
    readState,
    receipt,
  } = context;
  const before = await readState();
  const original = await observe(session, fixturePid); // The harness explicitly ACKs this ID.
  async function unacknowledged() {
    const reply = await engineCall(socket, session, {
      method: "observe",
      target: { kind: "pid", pid: fixturePid },
      limit: 500,
      maxDepth: 24,
      includeBlockers: false,
      requestWebAccessibility: false,
    });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const value = reply.data?.data as unknown as Observation;
    assert.equal(value.app.pid, fixturePid);
    assert.ok(value.observationId);
    return value;
  }
  const probe = (owner: string, id: string) =>
    engineCall(socket, owner, {
      method: "observation_published",
      observationId: id,
    });
  const error = (reply: EngineReply) => {
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "stale_observation");
    assert.equal(reply.error?.outcome, "refused");
    return reply.error?.message ?? "";
  };
  const hidden = await unacknowledged();
  const beforeAck = await probe(session, original.observationId);
  const hiddenLeak = (beforeAck.error?.message ?? "").includes(
    hidden.observationId,
  );
  await receipt({
    case: "stale-before-publication-ack",
    original: original.observationId,
    code: beforeAck.error?.code,
    outcome: beforeAck.error?.outcome,
    leakedUnpublishedId: hiddenLeak,
    message: (beforeAck.error?.message ?? "").replaceAll(
      hidden.observationId,
      "[unpublished]",
    ),
  });
  assert.equal(hiddenLeak, false, "unpublished identifier was disclosed");
  assert.match(error(beforeAck), /fresh observation/i);

  const acknowledged = await probe(session, hidden.observationId);
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged.error));
  const afterAck = await probe(session, original.observationId);
  await receipt({
    case: "stale-after-publication-ack",
    published: hidden.observationId,
    reply: afterAck,
  });
  assert.ok(
    error(afterAck).includes(hidden.observationId),
    "only the ACKed live AX ID may be suggested",
  );

  const missing = await probe(session, "00000000-0000-4000-8000-000000000000");
  const foreign = await probe(foreignSession, original.observationId);
  await receipt({ case: "stale-unknown-and-foreign", missing, foreign });
  assert.match(error(missing), /not known to this session/i);
  assert.equal(error(foreign), error(missing));

  const newerHidden = await unacknowledged();
  const afterRetirement = await probe(session, original.observationId);
  const newerLeak = (afterRetirement.error?.message ?? "").includes(
    newerHidden.observationId,
  );
  await receipt({
    case: "stale-retired-publication",
    code: afterRetirement.error?.code,
    outcome: afterRetirement.error?.outcome,
    leakedUnpublishedId: newerLeak,
    message: (afterRetirement.error?.message ?? "").replaceAll(
      newerHidden.observationId,
      "[unpublished]",
    ),
  });
  assert.equal(newerLeak, false, "newer unpublished identifier was disclosed");
  const message = error(afterRetirement);
  assert.doesNotMatch(message, new RegExp(hidden.observationId));
  assert.match(message, /fresh observation/i);
  const after = await readState();
  assert.equal(after.pid, before.pid);
  assert.equal(
    after.count,
    before.count,
    "publication probes must never dispatch fixture input",
  );
  assert.deepEqual(
    after.events,
    before.events,
    "publication probes must not change fixture events",
  );
  await receipt({ case: "stale-ack-fixture-unchanged", before, after });
}
