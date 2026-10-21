// VM-only caller: uses only the shipped engine wire contract and native lifecycle fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";
import {
  data,
  eventually,
  type Reply,
  refused,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

async function exchange(socket: string, frame: object, expectReply: boolean) {
  return new Promise<Reply | undefined>((done, reject) => {
    const connection = createConnection(socket);
    let response = "";
    let settled = false;
    const finish = (error?: Error, reply?: Reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error);
      else done(reply);
    };
    const timer = setTimeout(
      () => finish(new Error("pre-dispatch wire exchange timed out")),
      3000,
    );
    connection.on("error", (error) => finish(error));
    connection.on("connect", () =>
      connection.write(`${JSON.stringify(frame)}\n`),
    );
    connection.on("data", (chunk) => {
      response += String(chunk);
      if (!expectReply || response.length > 2_000_000) {
        finish(new Error("unexpected or oversized pre-dispatch wire response"));
        return;
      }
      const newline = response.indexOf("\n");
      if (newline >= 0) {
        try {
          finish(undefined, JSON.parse(response.slice(0, newline)) as Reply);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    connection.on("end", () => {
      // Cancel has no JSON reply: server EOF acknowledges that its pending cancellation has
      // been recorded. Never send the action merely because the local write was queued.
      if (expectReply)
        finish(new Error("engine closed before its action reply"));
      else finish();
    });
    connection.on("close", () => {
      if (!settled)
        finish(
          new Error("engine closed without a terminal frame or cancel EOF"),
        );
    });
  });
}

export async function verifySystemPredispatchCancellation(
  lab: Awaited<ReturnType<typeof setup>>,
  pid: number,
) {
  const records: Record<string, unknown>[] = [];
  const artifact = resolve(lab.privateDirectory, "predispatch-cancel.json");
  const socket = resolve(lab.privateDirectory, "engine.sock");
  try {
    for (const action of ["activate", "quit"]) {
      const snapshot = data<Snapshot>(
        await lab.call({
          method: "system_read",
          kind: "app",
          target: { kind: "pid", pid },
        }),
      );
      assert(snapshot.observationId && !snapshot.truncated);
      const window = snapshot.windows.find((row) => row.actionable);
      assert(window);
      const before = await eventually(
        lab.readFixture,
        (state) =>
          state.pid === pid && state.active === (frontmostApp().pid === pid),
        "native activation flag agrees with the observed foreground before cancellation",
      );
      const foreground = frontmostApp().pid;
      const id = randomUUID();
      await exchange(socket, { op: "cancel", id }, false);
      const cancellationAcknowledgedAt = new Date().toISOString();
      const reply = await exchange(
        socket,
        {
          op: "call",
          id,
          trace: { traceId: randomUUID(), spanId: randomUUID() },
          timeout_ms: 10_000,
          session_id: "system-a",
          request: {
            method: "system_action",
            observationId: snapshot.observationId,
            action,
          },
        },
        true,
      );
      assert(reply);
      const after = await lab.readFixture();
      records.push({
        action,
        id,
        cancellationAcknowledgedAt,
        reply,
        before,
        after,
        foregroundBefore: foreground,
        foregroundAfter: frontmostApp().pid,
      });
      await writeFile(
        artifact,
        JSON.stringify({ ok: false, records }, null, 2),
      );
      refused(reply, "cancelled");
      assert.equal(reply.error?.outcome, "cancelled");
      assert.equal(after.pid, before.pid);
      assert.equal(after.instance, before.instance);
      assert.equal(after.quitRequests, before.quitRequests);
      assert.equal(after.reopenRequests, before.reopenRequests);
      assert.equal(after.active, before.active);
      assert.deepEqual(after.windows, before.windows);
      assert.equal(frontmostApp().pid, foreground);
      const raised = data<{ requiresObservation: boolean }>(
        await lab.call({
          method: "system_action",
          observationId: snapshot.observationId,
          action: "raise",
          windowId: window.id,
        }),
      );
      assert.equal(raised.requiresObservation, true);
      await eventually(
        async () => frontmostApp().pid,
        (current) => current === foreground,
        "cancelled action consumed no authority and subsequent background raise preserves focus",
      );
    }
    await writeFile(
      artifact,
      JSON.stringify(
        {
          ok: true,
          records,
          scope: "acknowledged cancellation before action admission",
          unproven:
            "cancellation during final synchronous Activate/Quit revalidation",
        },
        null,
        2,
      ),
    );
  } catch (error) {
    await writeFile(
      artifact,
      JSON.stringify({ ok: false, error: String(error), records }, null, 2),
    );
    throw error;
  }
}
