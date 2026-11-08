// The distribution suite's direct engine socket: one control call, and a transparent transport
// fault for a real product E2E. The fault forwards requests unchanged to the app-owned engine and
// discards only the reply to an actual completed mutation. No worker data or native action result
// is synthesized, and the fixture remains the independent effect oracle.
import { randomUUID } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";

/** One raw engine call; resolves with the reply's data or rejects with its error. */
export function engineCall(
  socket: string,
  request: Record<string, unknown>,
  session = "distribution-control",
) {
  return new Promise<Record<string, unknown>>((yes, no) => {
    const connection = createConnection(socket);
    let response = "";
    connection.on("error", no);
    connection.on("connect", () =>
      connection.write(
        `${JSON.stringify({ op: "call", id: randomUUID(), trace: { traceId: randomUUID(), spanId: randomUUID() }, timeout_ms: 30000, session_id: session, input_wait_ms: 0, request })}\n`,
      ),
    );
    connection.on("data", (bytes) => {
      response += bytes;
      const newline = response.indexOf("\n");
      if (newline >= 0) {
        connection.end();
        const reply = JSON.parse(response.slice(0, newline));
        if (!reply.ok) no(new Error(JSON.stringify(reply.error)));
        else yes(reply.data.data as Record<string, unknown>);
      }
    });
    connection.setTimeout(35000, () =>
      connection.destroy(new Error("engine response timeout")),
    );
  });
}

export async function dropMutationReply(path: string, engineSocket: string) {
  const receipt = {
    mutationRequests: 0,
    droppedReplies: 0,
    methods: [] as string[],
  };
  const connections = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection(engineSocket);
    connections.add(client);
    connections.add(upstream);
    let request = "";
    let mutation = false;
    let parsed = false;
    let response = "";
    const forget = () => {
      connections.delete(client);
      connections.delete(upstream);
    };
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => {
      upstream.destroy();
      forget();
    });
    upstream.on("close", () => {
      client.end();
      forget();
    });
    client.on("data", (chunk) => {
      if (!parsed) {
        request += chunk.toString();
        if (request.length > 32 * 1024 * 1024) {
          client.destroy();
          return;
        }
        const newline = request.indexOf("\n");
        if (newline >= 0) {
          parsed = true;
          try {
            const frame = JSON.parse(request.slice(0, newline));
            const method = frame.request?.method;
            mutation = [
              "click",
              "set_value",
              "type_text",
              "press_key",
              "scroll",
              "compatibility_action",
            ].includes(method);
            if (mutation) {
              receipt.mutationRequests++;
              receipt.methods.push(method);
            }
          } catch {
            client.destroy();
            return;
          }
          request = "";
        }
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (mutation) {
        response += chunk.toString();
        if (response.length > 32 * 1024 * 1024) {
          client.destroy();
          return;
        }
        if (response.includes("\n")) {
          receipt.droppedReplies++;
          client.destroy();
        }
      } else client.write(chunk);
    });
  });
  await new Promise<void>((yes, no) => {
    server.once("error", no);
    server.listen(path, yes);
  });
  return {
    receipt,
    async close() {
      for (const connection of connections) connection.destroy();
      await new Promise<void>((yes) => server.close(() => yes()));
    },
  };
}
