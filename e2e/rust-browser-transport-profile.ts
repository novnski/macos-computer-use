// VM-only regression: credentials never widen an isolated profile's authenticated task scope.
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { type Endpoint, rawStatus } from "./rust-browser-transport-http";

type NativePacket = {
  type: string;
  clientId: string;
  message: { params: { probe?: string } };
};

export async function profileOwnerListener(
  endpoint: Endpoint,
  native: {
    scopes: ReadonlyMap<string, { taskId?: string }>;
    packet(
      predicate: (packet: NativePacket) => boolean,
      label?: string,
    ): Promise<NativePacket>;
  },
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.match(
    await rawStatus(
      endpoint,
      `Authorization: Bearer ${endpoint.token}\r\nx-macos-computer-use-task: transport-e2e\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
      "/cdp?tabId=41",
    ),
    /^HTTP\/1.1 403/,
    "a foreign task cannot bypass isolated ownership by knowing the endpoint token",
  );
  assert.equal(native.scopes.size, 0, "denied peers send no native scope");
  const owner = new WebSocket(`ws://127.0.0.1:${endpoint.port}/cdp?tabId=41`, {
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "x-macos-computer-use-task": "isolated-owner",
    },
  });
  owner.on("error", () => {});
  try {
    await once(owner, "open", { signal: AbortSignal.timeout(5000) });
    const response = once(owner, "message", {
      signal: AbortSignal.timeout(5000),
    });
    owner.send(
      JSON.stringify({
        id: 1,
        method: "Browser.getVersion",
        params: { probe: "profile-owner" },
        taskId: "forged-task",
        clientId: "forged-client",
      }),
    );
    assert.equal(JSON.parse((await response)[0].toString()).result.tabId, 41);
    const dispatched = await native.packet(
      (packet) =>
        packet.type === "cdp" &&
        packet.message.params.probe === "profile-owner",
      "isolated-owner dispatch",
    );
    assert.equal(
      native.scopes.get(dispatched.clientId)?.taskId,
      "isolated-owner",
      "the authenticated connection fixes task ownership",
    );
    assert.notEqual(dispatched.clientId, "forged-client");
    assert.ok(!Object.hasOwn(dispatched, "taskId"));
    assert.ok(!Object.hasOwn(dispatched.message, "taskId"));
    assert.ok(!Object.hasOwn(dispatched.message, "clientId"));
    const closed = once(owner, "close", { signal: AbortSignal.timeout(5000) });
    owner.close();
    await closed;
    await native.packet(
      (packet) =>
        packet.type === "disconnect" && packet.clientId === dispatched.clientId,
      "isolated-owner disconnect",
    );
  } finally {
    owner.terminate();
  }
}
