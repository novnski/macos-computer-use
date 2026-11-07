// VM E2E engine-wire proxy. Forwards real engine traffic and alters only the selected boundary:
// a dropped request never reaches the engine, a dropped reply is applied but never returned, and
// a held request waits at the proxy until the test releases it.
import { createConnection, createServer, type Socket } from "node:net";

export type Fault =
  | "drop-request"
  | "drop-reply"
  | "corrupt-screenshot"
  | "hold";
export type Seen = {
  at: number;
  method?: string;
  observationId?: string;
  captureId?: string;
  observationIds?: string[];
  faulted?: Fault;
};
export type Issued = {
  at: number;
  method: string;
  observationId: string;
  elements: { id: string; identifier?: string }[];
};

const LIMIT = 64 * 1024 * 1024;
type Frame = {
  request?: Omit<Seen, "at" | "faulted">;
};
type Reply = {
  data?: {
    data?: {
      observationId?: string;
      observation?: { observationId?: string; elements?: Issued["elements"] };
      elements?: Issued["elements"];
      screenshot?: { data?: unknown };
    };
  };
};

export async function publicationFaultProxy(
  path: string,
  engineSocket: string,
) {
  const connections = new Set<Socket>();
  const seen: Seen[] = [];
  const issued: Issued[] = [];
  const faults = new Map<string, { fault: Fault; left: number }>();
  const held: { method?: string; release: () => void }[] = [];
  const take = (method: string | undefined) => {
    const rule = method === undefined ? undefined : faults.get(method);
    if (!rule || rule.left <= 0) return undefined;
    rule.left -= 1;
    return rule.fault;
  };
  const server = createServer((client) => {
    const upstream = createConnection(engineSocket);
    connections.add(client);
    connections.add(upstream);
    let parsed = false;
    let method: string | undefined;
    let fault: Fault | undefined;
    let request = Buffer.alloc(0);
    let reply = Buffer.alloc(0);
    let replyRead = false;
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => {
      connections.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      connections.delete(upstream);
      client.end();
    });
    client.on("data", (chunk: Buffer) => {
      if (parsed) {
        upstream.write(chunk);
        return;
      }
      request = Buffer.concat([request, chunk]);
      const newline = request.indexOf(10);
      if (newline < 0) {
        if (request.length > LIMIT) client.destroy();
        return;
      }
      parsed = true;
      const frame = JSON.parse(
        request.subarray(0, newline).toString(),
      ) as Frame;
      method = frame.request?.method;
      fault = take(method);
      seen.push({
        at: Date.now(),
        method,
        observationId: frame.request?.observationId,
        captureId: frame.request?.captureId,
        observationIds: frame.request?.observationIds,
        faulted: fault,
      });
      if (fault === "drop-request") {
        client.destroy();
        upstream.destroy();
        return;
      }
      if (fault === "hold") {
        // A closed client destroys upstream, so a late release can never reach the engine.
        held.push({ method, release: () => upstream.write(request) });
        return;
      }
      upstream.write(request);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (fault === "drop-reply") {
        client.destroy();
        return;
      }
      if (replyRead || reply.length + chunk.length > LIMIT) {
        client.write(chunk);
        return;
      }
      reply = Buffer.concat([reply, chunk]);
      const newline = reply.indexOf(10);
      if (newline < 0) return;
      replyRead = true;
      let line = reply.subarray(0, newline);
      const rest = reply.subarray(newline);
      try {
        const value = JSON.parse(line.toString()) as Reply;
        const data = value.data?.data;
        const observation = data?.observation ?? data;
        if (method && observation?.observationId)
          issued.push({
            at: Date.now(),
            method,
            observationId: observation.observationId,
            elements: observation.elements ?? [],
          });
        if (fault === "corrupt-screenshot" && data?.screenshot) {
          data.screenshot.data = "!!!";
          line = Buffer.from(JSON.stringify(value));
        }
      } catch {
        // A progress frame or foreign body: forward it unchanged and record nothing.
      }
      client.write(Buffer.concat([line, rest]));
      reply = Buffer.alloc(0);
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(path, done);
  });
  return {
    seen,
    issued,
    fail(method: string, fault: Fault, times = Number.MAX_SAFE_INTEGER) {
      faults.set(method, { fault, left: times });
    },
    clear() {
      faults.clear();
    },
    held(method: string) {
      return held.filter((row) => row.method === method).length;
    },
    release(method: string) {
      for (let index = held.length - 1; index >= 0; index -= 1)
        if (held[index].method === method) held.splice(index, 1)[0].release();
    },
    abandoned(id: string) {
      return seen.filter(
        (row) =>
          row.method === "observation_abandon" &&
          !row.faulted &&
          row.observationIds?.includes(id),
      );
    },
    async close() {
      for (const connection of connections) connection.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
