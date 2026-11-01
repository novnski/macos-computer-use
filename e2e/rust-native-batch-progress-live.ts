// VM-only real batch step progress and fixture readback.
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { batchFaultProxy } from "./rust-native-batch-fault-proxy.js";

type ToolResponse = Awaited<ReturnType<Client["callTool"]>>;

export async function realBatchProgress(input: {
  client: Client;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
  parse: (reply: ToolResponse) => { ok: boolean };
}) {
  const { client, proxy } = input;
  const started = performance.now();
  const notes: {
    progress: number;
    total?: number;
    message?: string;
    at: number;
  }[] = [];
  const samples: { message?: string; count: number }[] = [];
  const reads: Promise<void>[] = [];
  const reply = await client.callTool(
    {
      name: "macos_batch",
      arguments: input.arguments,
    },
    {
      timeout: 30000,
      onprogress: (note) => {
        notes.push({ ...note, at: performance.now() - started });
        reads.push(
          input.readState().then((state) => {
            samples.push({ message: note.message, count: state.count });
          }),
        );
      },
    },
  );
  assert(input.parse(reply).ok);
  await Promise.all(reads);
  const finishedNotes = notes.length;
  await Bun.sleep(1200);
  assert.equal(
    notes.length,
    finishedNotes,
    "no progress after terminal response",
  );
  assert(notes.length >= 2, "long real batch reports progress");
  assert(notes[0].at >= 900, "no immediate progress for short calls");
  for (let index = 0; index < notes.length; index++) {
    const note = notes[index];
    assert.equal(note.total, 4);
    assert(note.progress > 0 && note.progress <= 4);
    assert.match(
      note.message ?? "",
      /^macos_batch: step [1-4] of 4 \((click|wait)\) last entered/,
    );
    if (index) {
      assert(
        note.progress > notes[index - 1].progress,
        "strictly increasing real step progress",
      );
      assert(
        note.at - notes[index - 1].at >= 800,
        "per-call notification rate remains bounded",
      );
    }
  }
  assert(
    samples.some(
      (sample) => /\(wait\)/.test(sample.message ?? "") && sample.count === 1,
    ),
    "wait progress coincides with independently observed single-click state",
  );
  assert.equal(
    (await input.readState()).count,
    2,
    "two real clicks and no replay",
  );
  assert.deepEqual(proxy.receipt.requestedProgress, [true]);
  assert.equal(proxy.receipt.batchRequests, 1);
  return {
    name: "real-step-progress-and-no-post-terminal-notes",
    notes,
    samples,
    proxy: { ...proxy.receipt },
    fixture: await input.readState(),
  };
}
