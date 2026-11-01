// VM test helper: forwards one real engine batch and observes its real progress frames.
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";

type Entry = { index: number; total: number; kind: string };
type Terminal = { id: string; ok: boolean; data?: unknown; error?: unknown };

export function startBatchWithProgress(
  socket: string,
  session: string,
  request: Record<string, unknown>,
) {
  const id = randomUUID();
  const connection = createConnection(socket);
  let input = "";
  let terminalSeen = false;
  let entrySeen = false;
  let resolveEntry!: (entry: Entry) => void;
  let rejectEntry!: (error: Error) => void;
  let resolveReply!: (reply: Terminal) => void;
  let rejectReply!: (error: Error) => void;
  const entered = new Promise<Entry>((resolve, reject) => {
    resolveEntry = resolve;
    rejectEntry = reject;
  });
  const reply = new Promise<Terminal>((resolve, reject) => {
    resolveReply = resolve;
    rejectReply = reject;
  });
  // Both promises can settle before the scenario awaits them.
  void entered.catch(() => {});
  void reply.catch(() => {});
  const timer = setTimeout(
    () => fail(new Error("batch progress wire timed out")),
    25_000,
  );
  function fail(error: Error) {
    clearTimeout(timer);
    if (!entrySeen) {
      entrySeen = true;
      rejectEntry(error);
    }
    if (!terminalSeen) {
      terminalSeen = true;
      rejectReply(error);
    }
    connection.destroy();
  }
  connection.once("error", (error) => fail(error));
  connection.once("close", () => {
    if (!terminalSeen)
      fail(new Error("batch progress wire closed before its terminal reply"));
  });
  connection.once("connect", () =>
    connection.write(
      `${JSON.stringify({
        op: "call",
        id,
        session_id: session,
        timeout_ms: 20_000,
        progress: true,
        trace: { traceId: randomUUID(), spanId: randomUUID() },
        request,
      })}\n`,
    ),
  );
  connection.on("data", (chunk) => {
    input += String(chunk);
    if (input.length > 2_000_000) {
      fail(new Error("batch progress wire exceeded its bound"));
      return;
    }
    for (;;) {
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      let frame: {
        id?: string;
        progress?: Entry;
        ok?: boolean;
        data?: unknown;
        error?: unknown;
      };
      try {
        frame = JSON.parse(line);
      } catch {
        fail(new Error("invalid batch progress frame"));
        return;
      }
      if (frame.id !== id) {
        fail(new Error("batch progress frame belongs to another request"));
        return;
      }
      if (frame.progress) {
        if (!entrySeen) {
          const entry = frame.progress;
          if (entry.index !== 0 || entry.total !== 3 || entry.kind !== "wait") {
            fail(
              new Error(
                `expected the initial wait entry: ${JSON.stringify(entry)}`,
              ),
            );
            return;
          }
          entrySeen = true;
          resolveEntry(entry);
        }
      } else if (typeof frame.ok === "boolean") {
        clearTimeout(timer);
        terminalSeen = true;
        if (!entrySeen) {
          entrySeen = true;
          rejectEntry(
            new Error("batch completed before its wait progress was observed"),
          );
        }
        resolveReply(frame as Terminal);
        connection.end();
        return;
      } else {
        fail(new Error("invalid batch terminal frame"));
        return;
      }
    }
  });
  return { id, entered, reply };
}
