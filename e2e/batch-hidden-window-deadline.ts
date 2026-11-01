import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { engine } from "./rust-startup-install-wire.js";

type Reply = {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; outcome: string };
};

// The public observe schema has no deadline option. Send the same engine request over
// the app's production socket to verify RequestControl's shorter deadline independently.
export async function hiddenObserveDeadline(
  socket: string,
  pid: number,
  timeout: number,
) {
  const session = `hidden-deadline-${randomUUID()}`;
  const receipt: {
    session: string;
    enrollment?: {
      ok: boolean;
      data?: { method: string };
      error?: { code: string; message: string };
    };
    reply?: Reply;
    ms?: number;
    operationError?: string;
    cleanup?: {
      ok: boolean;
      data?: { method: string };
      error?: { code: string; message: string };
    };
    cleanupError?: string;
  } = { session };
  try {
    receipt.enrollment = await engine(
      socket,
      { method: "session_connected" },
      session,
    );
    if (
      !receipt.enrollment.ok ||
      receipt.enrollment.data?.method !== "session_connected"
    ) {
      throw new Error(
        `session enrollment failed: ${JSON.stringify(receipt.enrollment)}`,
      );
    }
    const started = Date.now();
    try {
      receipt.reply = await new Promise<Reply>((done, reject) => {
        const connection = createConnection(socket);
        let received = "";
        const guard = setTimeout(() => {
          connection.destroy();
          reject(new Error("hidden observe deadline probe timed out"));
        }, timeout + 2500);
        connection.on("error", (error) => {
          clearTimeout(guard);
          reject(error);
        });
        connection.on("connect", () => {
          connection.write(
            `${JSON.stringify({
              op: "call",
              id: randomUUID(),
              trace: { traceId: randomUUID(), spanId: randomUUID() },
              timeout_ms: timeout,
              session_id: session,
              request: {
                method: "perceive",
                observe: {
                  target: { kind: "pid", pid },
                  limit: 500,
                  maxDepth: 14,
                  includeBlockers: false,
                  requestWebAccessibility: false,
                },
                includeScreenshot: true,
                allowMissingScreenshot: true,
              },
            })}\n`,
          );
        });
        connection.on("data", (chunk) => {
          received += String(chunk);
          if (received.length > 1_000_000) {
            clearTimeout(guard);
            connection.destroy();
            reject(new Error("engine reply exceeded bound"));
            return;
          }
          const newline = received.indexOf("\n");
          if (newline >= 0) {
            clearTimeout(guard);
            connection.end();
            try {
              done(JSON.parse(received.slice(0, newline)) as Reply);
            } catch (error) {
              reject(error);
            }
          }
        });
        connection.on("end", () => {
          if (!received.includes("\n")) {
            clearTimeout(guard);
            reject(new Error("engine ended before deadline reply"));
          }
        });
      });
    } finally {
      receipt.ms = Date.now() - started;
    }
  } catch (error) {
    receipt.operationError = String(error);
  } finally {
    // A lost enrollment reply is uncertain: always attempt cleanup for this same owner.
    try {
      receipt.cleanup = await engine(
        socket,
        { method: "session_disconnected" },
        session,
      );
      if (
        !receipt.cleanup.ok ||
        receipt.cleanup.data?.method !== "session_disconnected"
      ) {
        receipt.cleanupError = `session cleanup failed: ${JSON.stringify(receipt.cleanup)}`;
      }
    } catch (error) {
      receipt.cleanupError = String(error);
    }
  }
  return receipt;
}
