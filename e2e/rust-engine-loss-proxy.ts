// Guest E2E wire relay. Each accepted connection pins the current destination. Test controls
// can switch the next connection or hide the owner's binding advertisement from Health.
import { createConnection, createServer, type Socket } from "node:net";

type WireRequest = {
  id: string;
  op: string;
  session_id?: {
    id: string;
    expectedOwner: { pid: number; processStart: number; instanceId: string };
  };
  request?: { method?: string };
};

type WireReply = {
  ok?: boolean;
  ownerBinding?: boolean;
  error?: { code?: string; outcome?: string };
};

export async function engineLossProxy(path: string, initial: string) {
  let destination = initial;
  let hideOwnerBinding = false;
  const sockets = new Set<Socket>();
  const requests: { to: string; frame: WireRequest }[] = [];
  const refusals: { to: string; reply: WireReply }[] = [];
  const server = createServer((client) => {
    const to = destination;
    const hide = hideOwnerBinding;
    const upstream = createConnection(to);
    sockets.add(client);
    sockets.add(upstream);
    client.once("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => sockets.delete(upstream));
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());

    let request: WireRequest | undefined;
    let requestPrefix = Buffer.alloc(0);
    let replyPrefix = Buffer.alloc(0);
    let replyRecorded = false;
    const limit = 1024 * 1024;
    client.on("data", (chunk: Buffer) => {
      if (!request) {
        requestPrefix = Buffer.concat([requestPrefix, chunk]);
        const newline = requestPrefix.indexOf(10);
        if (requestPrefix.length > limit) {
          client.destroy();
          return;
        }
        if (newline !== -1) {
          request = JSON.parse(
            requestPrefix.subarray(0, newline).toString(),
          ) as WireRequest;
          requests.push({ to, frame: request });
          requestPrefix = Buffer.alloc(0);
        }
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (replyRecorded) {
        client.write(chunk);
        return;
      }
      replyPrefix = Buffer.concat([replyPrefix, chunk]);
      const newline = replyPrefix.indexOf(10);
      if (replyPrefix.length > limit) {
        client.destroy();
        return;
      }
      if (newline === -1) return;
      const reply = JSON.parse(
        replyPrefix.subarray(0, newline).toString(),
      ) as WireReply;
      if (reply.error?.code === "engine_owner_mismatch") {
        refusals.push({ to, reply });
      }
      if (hide && request?.request?.method === "health") {
        delete reply.ownerBinding;
        client.write(`${JSON.stringify(reply)}\n`);
        client.write(replyPrefix.subarray(newline + 1));
      } else {
        client.write(replyPrefix);
      }
      replyPrefix = Buffer.alloc(0);
      replyRecorded = true;
    });
    upstream.on("end", () => client.end());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    requests,
    refusals,
    switchTo(path: string) {
      destination = path;
    },
    hideOwnerBinding() {
      hideOwnerBinding = true;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
