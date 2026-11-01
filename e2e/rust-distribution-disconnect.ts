// Transparent transport fault for a real product E2E: requests are forwarded unchanged to the
// app-owned engine. Only the reply to an actual completed mutation is discarded. No worker data
// or native action result is synthesized, and the fixture remains the independent effect oracle.
import { createConnection, createServer, type Socket } from "node:net";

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
