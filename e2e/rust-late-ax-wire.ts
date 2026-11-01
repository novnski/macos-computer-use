// VM-only raw engine transport for late-action terminal receipts. No SDK abort hides the reply.
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";

export type EngineReply = {
  id: string;
  ok: boolean;
  data?: { method?: string; data?: Record<string, unknown> };
  error?: {
    code: string;
    message: string;
    outcome: string;
    details?: Record<string, unknown>;
  };
};
export function startEngineCall(
  socket: string,
  session: string,
  request: Record<string, unknown>,
  timeoutMs = 15_000,
) {
  const id = randomUUID();
  const startedAt = Date.now();
  const result = new Promise<EngineReply>((resolve, reject) => {
    const connection = createConnection(socket);
    let response = "";
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished)
        connection.destroy(new Error("bounded engine reply timed out"));
    }, timeoutMs + 3_000);
    connection.on("error", (error) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(error);
      }
    });
    connection.on("connect", () => {
      connection.write(
        `${JSON.stringify({ op: "call", id, trace: { traceId: randomUUID(), spanId: randomUUID() }, timeout_ms: timeoutMs, session_id: session, request })}\n`,
      );
    });
    connection.on("data", (chunk) => {
      response += String(chunk);
      if (response.length > 4_000_000) {
        connection.destroy(new Error("engine reply exceeded E2E bound"));
        return;
      }
      const newline = response.indexOf("\n");
      if (newline < 0 || finished) return;
      finished = true;
      clearTimeout(timer);
      connection.end();
      try {
        const reply = JSON.parse(response.slice(0, newline)) as EngineReply;
        if (reply.id !== id) throw new Error("engine reply id mismatch");
        resolve(reply);
      } catch (error) {
        reject(error);
      }
    });
    connection.on("close", () => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(new Error("engine connection closed without terminal reply"));
      }
    });
  });
  // The caller deliberately waits for a fixture receipt before awaiting the terminal response.
  void result.catch(() => undefined);
  return { id, startedAt, result };
}
export async function cancelEngineCall(socket: string, id: string) {
  await new Promise<void>((resolve, reject) => {
    const connection = createConnection(socket);
    connection.setTimeout(3_000, () =>
      connection.destroy(new Error("cancel connection timed out")),
    );
    connection.on("error", reject);
    connection.on("connect", () =>
      connection.end(`${JSON.stringify({ op: "cancel", id })}\n`),
    );
    connection.on("close", () => resolve());
  });
}
export async function engineCall(
  socket: string,
  session: string,
  request: Record<string, unknown>,
  timeoutMs = 15_000,
) {
  return startEngineCall(socket, session, request, timeoutMs).result;
}
