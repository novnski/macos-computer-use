import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
export async function scenario14(suiteContext: {
  dir: typeof import("./waits.js").dir;
  main: typeof import("./waits.js").main;
  condition: typeof import("./waits.js").condition;
}) {
  const { dir, condition } = suiteContext;

  const path = resolve(dir, "progress.txt");
  type Note = {
    at: number;
    progress: number;
    total?: number;
    message?: string;
  };
  const notes: Note[] = [];
  const started = Date.now();
  const writer = setTimeout(() => void writeFile(path, "ready"), 3500);
  const result = await suiteContext.main.callTool(
    {
      name: "macos_wait",
      arguments: {
        conditions: condition({ kind: "file", path, state: "exists" }),
        timeoutMs: 10000,
      },
    },
    {
      timeout: 60000,
      onprogress: (value) => notes.push({ at: Date.now() - started, ...value }),
    },
  );
  clearTimeout(writer);
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.ok(
    notes.length >= 2 && notes.length <= 5,
    `${notes.length} notifications in 3.5 s`,
  );
  assert.ok((notes[0]?.at ?? 0) >= 900, `first after ${notes[0]?.at} ms`);
  for (const [index, note] of notes.entries()) {
    assert.equal(note.total, 10, "total is the timeout in seconds");
    assert.match(note.message ?? "", /^macos_wait: /);
    if (index > 0) {
      const previous = notes[index - 1] as Note;
      assert.ok(note.progress > previous.progress, "progress increases");
      assert.ok(
        note.at - previous.at >= 800,
        `gap ${note.at - previous.at} ms`,
      );
    }
  }
  const quick: unknown[] = [];
  const immediate = await suiteContext.main.callTool(
    {
      name: "macos_wait",
      arguments: {
        conditions: condition({ kind: "file", path, state: "exists" }),
        timeoutMs: 5000,
      },
    },
    { timeout: 60000, onprogress: (value) => quick.push(value) },
  );
  assert.ok(!immediate.isError);
  assert.equal(quick.length, 0, "a call under one second sends none");
  return { notes, quick: quick.length };
}
