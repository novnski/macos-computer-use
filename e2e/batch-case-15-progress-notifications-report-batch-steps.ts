import assert from "node:assert/strict";
export async function scenario15(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  client: typeof import("./batch.js").client;
  app: typeof import("./batch.js").app;
}) {
  const { reset, readState, observe, element, app } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  type Note = {
    at: number;
    progress: number;
    total?: number;
    message?: string;
  };
  const notes: Note[] = [];
  const started = Date.now();
  const result = await suiteContext.client.callTool(
    {
      name: "macos_batch",
      arguments: {
        app: app(),
        observationId: observation.observationId,
        steps: [
          { type: "click", elementId: increment.elementId },
          { type: "wait", ms: 1500 },
          { type: "wait", ms: 1500 },
          { type: "click", elementId: increment.elementId },
        ],
      },
    },
    {
      timeout: 60000,
      onprogress: (value) => notes.push({ at: Date.now() - started, ...value }),
    },
  );
  assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 400));
  assert.ok(
    notes.length >= 2 && notes.length <= 5,
    `${notes.length} notifications`,
  );
  assert.ok((notes[0]?.at ?? 0) >= 900, `first after ${notes[0]?.at} ms`);
  for (const [index, note] of notes.entries()) {
    assert.equal(note.total, 4, "total is the step count");
    assert.ok(note.progress >= 0 && note.progress <= 4);
    assert.match(note.message ?? "", /^macos_batch: step \d of 4/);
    if (index > 0) {
      const previous = notes[index - 1] as Note;
      assert.ok(note.progress > previous.progress, "progress increases");
      assert.ok(
        note.at - previous.at >= 800,
        `gap ${note.at - previous.at} ms`,
      );
    }
  }
  assert.ok(
    notes.some((note) => /\(wait\)/.test(note.message ?? "")),
    "names the running step kind",
  );
  assert.equal((await readState()).count, start.count + 2);
  return { notes };
}
