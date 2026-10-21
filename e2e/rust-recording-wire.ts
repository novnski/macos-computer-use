// Test-side caller of the shipped app-owned engine protocol; no isolated recording implementation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";

export type RecordingState = {
  recordingId: string;
  state: string;
  path: string | null;
  errorCode: string | null;
  stopReason: string | null;
  bytes: number;
  frames: number;
  durationSeconds: number;
};
export type Reply = {
  id: string;
  ok: boolean;
  data?: { method: string; data: RecordingState };
  error?: { code: string; message: string; outcome: string };
};

export function engineWire(socketPath: string) {
  const replies: Reply[] = [];
  function send(
    message: object,
    replyExpected: boolean,
  ): Promise<Reply | undefined> {
    return new Promise((accept, reject) => {
      const socket = createConnection(socketPath);
      let bytes = "";
      socket.setTimeout(20_000, () =>
        socket.destroy(new Error("engine wire timed out")),
      );
      socket.on("error", reject);
      socket.on("data", (part) => {
        bytes += part.toString();
        if (bytes.length > 128_000)
          socket.destroy(new Error("oversized engine reply"));
        const end = bytes.indexOf("\n");
        if (end < 0) return;
        try {
          const reply = JSON.parse(bytes.slice(0, end)) as Reply;
          replies.push(reply);
          accept(reply);
        } catch (error) {
          reject(error);
        } finally {
          socket.destroy();
        }
      });
      socket.once("close", () => {
        if (!replyExpected) accept(undefined);
        else if (!bytes.includes("\n"))
          reject(new Error("engine closed without its reply"));
      });
      socket.once("connect", () =>
        socket.write(`${JSON.stringify(message)}\n`),
      );
    });
  }
  return {
    replies,
    call(session: string, request: object, timeoutMs = 15_000) {
      const id = randomUUID();
      const reply = send(
        {
          op: "call",
          id,
          session_id: session,
          timeout_ms: timeoutMs,
          trace: { traceId: randomUUID(), spanId: randomUUID() },
          request,
        },
        true,
      ).then((value) => {
        assert.ok(value);
        assert.equal(value.id, id);
        return value;
      });
      // Register a rejection handler immediately: concurrent calls can finish before the scenario
      // reaches its await, and the original promise still preserves that failure.
      void reply.catch(() => {});
      return { id, reply };
    },
    async cancel(id: string) {
      await send({ op: "cancel", id }, false);
    },
  };
}

export function recording(reply: Reply): RecordingState {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.data?.method, "recording");
  assert.ok(reply.data);
  return reply.data.data;
}

export function admitted(reply: Reply, code: string) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, code);
  assert.equal(reply.error?.outcome, "unknown");
  assert.match(
    reply.error?.message ?? "",
    /admitted.*inspect.*do not replay start/,
  );
  assert.doesNotMatch(
    reply.error?.message ?? "",
    /before dispatch|nothing was sent/i,
  );
}
