// Cells from one MCP connection run in request order. Failure inventory and contract:
// docs/features/rust-javascript-runtime.md, "Cell order within one connection". W1 saw the second
// of two concurrent calls run first (`ReferenceError: raced is not defined`, PR #22).
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

export async function jsCellOrder(options: {
  js: (code: string, signal?: AbortSignal) => Promise<ToolResult>;
  output: (result: ToolResult) => string;
  pass: (name: string) => void;
  evidence: Record<string, unknown>;
}) {
  const { js, output, pass, evidence } = options;
  const expected = JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7]);
  const read = async (code: string) => {
    const reply = await js(`nodeRepl.write(JSON.stringify(${code}));`);
    assert.notEqual(reply.isError, true, output(reply));
    return output(reply);
  };

  // Eight calls sent together; each later cell needs the first cell's definition, and the
  // array records the order they actually ran in.
  const rounds: string[] = [];
  for (let round = 0; round < 4; round += 1) {
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        js(
          index === 0
            ? "globalThis.cellOrder=[0];void 0;"
            : `cellOrder.push(${index});void 0;`,
        ),
      ),
    );
    replies.forEach((reply, index) => {
      assert.notEqual(
        reply.isError,
        true,
        `round ${round}, cell ${index}: ${output(reply)}`,
      );
    });
    const seen = (await read("cellOrder")).match(/\[[\d,]*\]/)?.[0] ?? "";
    rounds.push(seen);
    assert.equal(seen, expected, `round ${round}: cells ran out of order`);
  }
  pass("cells from one connection run in request order");

  // A cancelled queued cell keeps no place: it never runs, and the cell after it still runs
  // after the one that was running.
  const abort = new AbortController();
  const running = js(
    `globalThis.orderRunning="ran";globalThis.orderCancelled=null;await new Promise(r=>setTimeout(r,1500));void 0;`,
  );
  const cancelled = js(
    `globalThis.orderCancelled="ran";void 0;`,
    abort.signal,
  ).then(
    (reply) => ({ reply: output(reply) }),
    (error: unknown) => ({ error: String(error) }),
  );
  const after = js(
    `nodeRepl.write(JSON.stringify({running:orderRunning,cancelled:orderCancelled}));`,
  );
  await Bun.sleep(200);
  abort.abort();
  const [ran, gone, next] = await Promise.all([running, cancelled, after]);
  assert.notEqual(ran.isError, true, output(ran));
  assert.notEqual(next.isError, true, output(next));
  assert.match(
    output(next),
    /\{"running":"ran","cancelled":null\}/,
    "the next cell ran after the running one and the cancelled one never ran",
  );
  evidence.cellOrder = { rounds, cancelled: gone, next: output(next) };
  pass("a cancelled queued cell does not hold up the next one");
}
