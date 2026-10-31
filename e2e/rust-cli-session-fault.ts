// Explicit transport fault only: the real engine receives each unchanged request. Drop one
// genuine SessionConnected acknowledgement; never synthesize a successful tool/worker reply.
import { createConnection, createServer, type Socket } from "node:net";

export async function dropCliEnrollmentReply(
  path: string,
  engineSocket: string,
) {
  const receipt = {
    kernelPeerIsFaultProxy: true,
    methods: [] as { method: string; session: string }[],
    droppedReplies: 0,
  };
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection(engineSocket);
    sockets.add(client);
    sockets.add(upstream);
    let request = "";
    let parsed = false;
    let enrollment = false;
    let reply = "";
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      client.end();
    });
    client.on("data", (chunk) => {
      if (!parsed) {
        request += String(chunk);
        if (request.length > 1_000_000) {
          client.destroy();
          return;
        }
        const newline = request.indexOf("\n");
        if (newline >= 0) {
          parsed = true;
          try {
            const frame = JSON.parse(request.slice(0, newline));
            const method = String(frame.request?.method ?? "");
            receipt.methods.push({ method, session: String(frame.session_id) });
            enrollment = method === "session_connected";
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
      if (!enrollment) {
        client.write(chunk);
        return;
      }
      reply += String(chunk);
      if (reply.length > 1_000_000) client.destroy();
      else if (reply.includes("\n")) {
        receipt.droppedReplies++;
        client.destroy();
      }
    });
  });
  await new Promise<void>((yes, no) => {
    server.once("error", no);
    server.listen(path, yes);
  });
  return {
    receipt,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((yes) => server.close(() => yes()));
    },
  };
}
