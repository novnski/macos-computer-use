// VM-only wire peers exercise the shipped Rust caller, including failures a valid host rejects.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";

export async function callerWireFailures(
  registryDirectory: string,
  probe: (mode: string, id: string) => Promise<{ outcome: string }>,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const outcomes: string[] = [];
  for (const kind of [
    "oversized-response-header",
    "fragmented-response-limit",
    "malformed-error-code",
    "missing-reply-outcome",
    "ambiguous-reply",
    "unsolicited-compression",
  ]) {
    const token = randomBytes(32).toString("hex");
    const id = `rust-caller-${kind}`;
    const server = createServer((request, response) => {
      assert.ok(
        request.headers.authorization === `Bearer ${token}`,
        "wire peer authenticates status",
      );
      assert.equal(request.url, "/status");
      response.end(
        JSON.stringify({ connected: true, pid: process.pid, instanceId: id }),
      );
    });
    const peers = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
    });
    server.on("upgrade", (request, socket, head) => {
      socket.on("error", () => {});
      assert.ok(
        request.headers.authorization === `Bearer ${token}`,
        "wire peer authenticates upgrade",
      );
      assert.equal(
        request.headers["x-macos-computer-use-task"],
        "transport-e2e",
      );
      peers.handleUpgrade(request, socket, head, (peer) => {
        peer.on("error", () => {});
        peer.once("message", (data) => {
          const message = JSON.parse(data.toString());
          if (kind === "oversized-response-header") {
            const header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 127;
            header.writeBigUInt64BE(2n * 1024n * 1024n + 1n, 2);
            socket.write(header); // Deliberately withhold the oversized frame's body.
          } else if (kind === "fragmented-response-limit") {
            const response = JSON.stringify({
              id: message.id,
              result: { padding: "x".repeat(2_200_000) },
            });
            peer.send(response.slice(0, 1_100_000), { fin: false });
            peer.send(response.slice(1_100_000), { fin: true });
          } else if (kind === "malformed-error-code") {
            peer.send(
              JSON.stringify({ id: message.id, error: { code: "invalid" } }),
            );
          } else if (kind === "missing-reply-outcome") {
            peer.send(JSON.stringify({ id: message.id }));
          } else if (kind === "ambiguous-reply") {
            peer.send(
              JSON.stringify({
                id: message.id,
                result: {},
                error: { code: -32042 },
              }),
            );
          } else {
            socket.write(Buffer.from([0xc1, 0])); // RSV1 without negotiated compression.
          }
        });
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const record = resolve(registryDirectory, `${process.pid}.json`);
    let registered = false;
    try {
      await writeFile(
        record,
        JSON.stringify({
          pid: process.pid,
          browserPid: process.ppid,
          id,
          name: "Wire peer",
          type: "extension",
          protocolVersion: 3,
          port: address.port,
          token,
        }),
        { mode: 0o600, flag: "wx" },
      );
      registered = true;
      assert.equal((await probe("peer-failure", id)).outcome, "passed", kind);
      outcomes.push(kind);
    } finally {
      for (const peer of peers.clients) peer.terminate();
      peers.close();
      server.closeAllConnections();
      await new Promise<void>((accept) => server.close(() => accept()));
      if (registered) await unlink(record);
    }
  }
  return outcomes;
}
