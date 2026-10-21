// VM-only process E2E: the real Rust native host, a framed extension peer and the public Rust
// BrowserTransport caller. Failure inventory lives in docs/features/rust-browser-transport.md.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  chmod,
  mkdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { WebSocket } from "ws";
import { receiveNativePacket } from "../extension/native-transport.js";

if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
  throw new Error("rust-browser-transport must run in a test VM");

const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-browser-transport-${Date.now()}`,
);
const privateDirectory = resolve(artifact, "private");
const registryDirectory = resolve(privateDirectory, "registry");
const trace = resolve(privateDirectory, "trace.jsonl");
await mkdir(registryDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
const hostBinary = resolve(root, "dist/mcu-browser-host");
const probeBinary = resolve(root, "dist/mcu-browser-probe");
const environment = {
  ...process.env,
  MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registryDirectory,
  MACOS_COMPUTER_USE_TRACE_FILE: trace,
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
};
const records: { name: string; outcome: string }[] = [];
const canary = "private-browser-transport-canary";
type CdpMessage = {
  id: number;
  method: string;
  params: { probe?: string; [name: string]: unknown };
};
type Packet = {
  type: string;
  clientId: string;
  tabId?: number;
  message: CdpMessage;
};
type Endpoint = { pid: number; port: number; token: string; id: string };

function frame(packet: unknown) {
  const data = Buffer.from(JSON.stringify(packet));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header, data]);
}

class NativePeer extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<[number | null, NodeJS.Signals | null]>;
  readonly packets: Packet[] = [];
  readonly scopes = new Map<string, Packet>();
  readonly delayed = new Map<string, CdpMessage[]>();
  readonly traceFile = resolve(privateDirectory, `trace-${randomUUID()}.jsonl`);
  stderr = "";
  buffered = Buffer.alloc(0);
  endpoint?: Endpoint;

  constructor(extra: NodeJS.ProcessEnv = {}) {
    super();
    this.child = spawn(hostBinary, [], {
      env: {
        ...environment,
        ...extra,
        MACOS_COMPUTER_USE_TRACE_FILE: this.traceFile,
      },
    });
    this.child.stdin.on("error", () => {});
    this.exited = new Promise((accept) =>
      this.child.once("exit", (code, signal) => accept([code, signal])),
    );
    this.child.stderr.on("data", (bytes) => {
      this.stderr += bytes;
    });
    this.child.stdout.on("data", (bytes: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, bytes]);
      while (this.buffered.length >= 4) {
        const size = this.buffered.readUInt32LE();
        assert.ok(
          size > 0 && size <= 1024 * 1024,
          "every native frame fits Chrome's limit",
        );
        if (this.buffered.length < size + 4) break;
        const packet = JSON.parse(
          this.buffered.subarray(4, size + 4).toString(),
        );
        this.buffered = this.buffered.subarray(size + 4);
        this.packets.push(packet);
        this.emit("packet", packet);
        this.route(packet);
      }
    });
  }

  send(packet: unknown) {
    this.child.stdin.write(frame(packet));
  }

  route(packet: Packet) {
    if (packet.type === "scope") {
      this.scopes.set(packet.clientId, packet);
      return;
    }
    if (packet.type !== "cdp") return;
    const scope = this.scopes.get(packet.clientId);
    assert.ok(scope, "scope reaches extension before CDP");
    const message = packet.message;
    const probe = message.params?.probe;
    const reply = (value: unknown) =>
      this.send({ type: "cdp", clientId: packet.clientId, message: value });
    if (probe === "crash-now") {
      this.child.kill("SIGKILL");
      return;
    }
    if (probe && ["timeout", "cancel", "drop", "crash"].includes(probe)) {
      if (probe !== "timeout")
        reply({ method: "Target.probeHeld", params: { kind: probe } });
      return;
    }
    if (probe === "remote-error") {
      reply({ id: message.id, error: { code: -32042, message: canary } });
      return;
    }
    if (probe === "first" || probe === "second") {
      const delayed = this.delayed.get(packet.clientId) ?? [];
      delayed.push(message);
      this.delayed.set(packet.clientId, delayed);
      if (delayed.length === 2) {
        const [second, first] = [...delayed].reverse();
        reply({
          id: second.id,
          result: { probe: second.params.probe, tabId: scope.tabId },
        });
        const response = frame({
          type: "cdp",
          clientId: packet.clientId,
          message: {
            id: first.id,
            result: { probe: first.params.probe, tabId: scope.tabId },
          },
        });
        this.child.stdin.write(response.subarray(0, 9));
        // A real HTTP accept while a native body is incomplete must not cancel that frame read.
        assert.ok(this.endpoint);
        void status(this.endpoint).then((code) => {
          assert.equal(code, 200);
          this.child.stdin.write(response.subarray(9));
        });
      }
      return;
    }
    if (message.method === "Target.setDiscoverTargets")
      reply({ method: "Target.targetCreated", params: { tabId: scope.tabId } });
    reply({ id: message.id, result: { probe, tabId: scope.tabId ?? null } });
  }

  async packet(predicate: (packet: Packet) => boolean): Promise<Packet> {
    const existing = this.packets.find(predicate);
    if (existing) return existing;
    const abort = AbortSignal.timeout(5000);
    for (;;) {
      const [packet] = await once(this, "packet", { signal: abort });
      if (predicate(packet)) return packet;
    }
  }

  async hello(id: string) {
    const bytes = frame({
      type: "hello",
      instanceId: id,
      name: `Chromium λ ${canary}`,
      protocolVersion: 3,
    });
    // Distinct writes cover arbitrary framing boundaries without fixed sleeps.
    for (const byte of bytes.subarray(0, 4))
      this.child.stdin.write(Buffer.from([byte]));
    this.child.stdin.write(bytes.subarray(4, 17));
    this.child.stdin.write(bytes.subarray(17));
    await this.packet((packet) => packet.type === "ready");
    this.endpoint = JSON.parse(
      await readFile(
        resolve(registryDirectory, `${this.child.pid}.json`),
        "utf8",
      ),
    );
    assert.equal(
      (await stat(resolve(registryDirectory, `${this.child.pid}.json`))).mode &
        0o777,
      0o600,
    );
    return this.endpoint as Endpoint;
  }

  async stop() {
    if (this.child.exitCode === null && this.child.signalCode === null)
      this.child.kill("SIGTERM");
    await Promise.race([
      this.exited,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error("native host did not stop")),
          5000,
        );
        timer.unref();
      }),
    ]);
  }
}

async function probe(mode: string, id: string) {
  const child = spawn(probeBinary, [mode, id], { env: environment });
  let output = "";
  let stderr = "";
  child.stdout.on("data", (data) => {
    output += data;
  });
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const [exit] = await once(child, "exit", {
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(exit, 0, `Rust public caller completed: ${stderr}`);
  return JSON.parse(output);
}

async function status(
  endpoint: Endpoint,
  token = endpoint.token,
  origin?: string,
) {
  return new Promise<number>((accept, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: "/status",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(origin ? { Origin: origin } : {}),
        },
      },
      (response) => {
        response.resume();
        accept(response.statusCode ?? 0);
      },
    );
    req.setTimeout(3000, () => req.destroy(new Error("status timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function rawStatus(endpoint: Endpoint, headers: string) {
  const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
  let result = "";
  socket.setTimeout(3000, () => socket.destroy(new Error("raw HTTP timeout")));
  const ended = once(socket, "close");
  socket.on("data", (data) => {
    result += data;
  });
  socket.write(`GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}\r\n\r\n`);
  await ended;
  return result;
}

const hosts: NativePeer[] = [];
let outcome = "failed";
try {
  const host = new NativePeer();
  hosts.push(host);
  const endpoint = await host.hello("rust-transport-fixture");
  assert.equal(await status(endpoint), 200);
  for (const token of ["", "wrong", "é".repeat(64), endpoint.token.slice(1)])
    assert.equal(await status(endpoint, token), 403);
  assert.equal(
    await status(endpoint, endpoint.token, "https://example.invalid"),
    403,
  );
  assert.match(
    await rawStatus(
      endpoint,
      `Authorization: Bearer ${endpoint.token}\r\nAuthorization: Bearer ${endpoint.token}`,
    ),
    /^HTTP\/1.1 403/,
  );
  assert.equal(
    await status(endpoint),
    200,
    "rejected peers leave the host alive",
  );
  records.push({ name: "authentication-and-origin", outcome: "passed" });

  const socket = new WebSocket(`ws://127.0.0.1:${endpoint.port}/cdp?tabId=41`, {
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "x-macos-computer-use-task": "transport-e2e",
    },
  });
  await once(socket, "open");
  const rejected = once(socket, "message");
  socket.send(
    JSON.stringify({
      id: 1,
      method: "MacOSComputerUse.command",
      params: { tabId: 42, method: "Input.dispatchKeyEvent" },
      clientId: "forged",
      taskId: "forged",
    }),
  );
  assert.equal(JSON.parse((await rejected)[0].toString()).error.code, -32601);
  const scoped = once(socket, "message");
  socket.send(
    JSON.stringify({
      id: 2,
      method: "Browser.getVersion",
      params: { tabId: 42 },
    }),
  );
  assert.equal(JSON.parse((await scoped)[0].toString()).error.code, -32602);
  const closed = once(socket, "close");
  socket.close();
  await closed;
  assert.ok(
    !host.packets.some(
      (packet) =>
        packet.type === "cdp" &&
        packet.message.method === "MacOSComputerUse.command",
    ),
  );
  records.push({ name: "unsupported-and-scope-refusal", outcome: "passed" });

  assert.equal((await probe("contract", endpoint.id)).outcome, "passed");
  assert.ok(
    !host.packets.some((packet) =>
      ["pre-cancel", "zero-deadline", "after-stop"].includes(
        packet.message?.params?.probe ?? "",
      ),
    ),
  );
  records.push({
    name: "rust-caller-routing-events-cancel-timeout-drop",
    outcome: "passed",
  });

  const isolated = new NativePeer({
    MACOS_COMPUTER_USE_ISOLATED_PROFILE: "private-profile",
    MACOS_COMPUTER_USE_ISOLATED_TASK: "isolated-owner",
  });
  hosts.push(isolated);
  const isolatedEndpoint = await isolated.hello("isolated-fixture");
  assert.ok(
    !(await probe("discover", "transport-e2e")).endpoints.some(
      (entry: Endpoint) => entry.id === isolatedEndpoint.id,
    ),
  );
  assert.ok(
    (await probe("discover", "isolated-owner")).endpoints.some(
      (entry: Endpoint) => entry.id === isolatedEndpoint.id,
    ),
  );
  records.push({ name: "profile-owner-discovery", outcome: "passed" });

  const recordPath = resolve(registryDirectory, `${host.child.pid}.json`);
  await chmod(recordPath, 0o644);
  assert.ok(
    !(await probe("discover", "transport-e2e")).endpoints.some(
      (entry: Endpoint) => entry.id === endpoint.id,
    ),
  );
  await chmod(recordPath, 0o600);
  const symlinkRegistry = resolve(privateDirectory, "symlink-registry");
  await symlink(registryDirectory, symlinkRegistry);
  const denied = new NativePeer({
    MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: symlinkRegistry,
  });
  hosts.push(denied);
  denied.send({
    type: "hello",
    instanceId: "unsafe-registry",
    protocolVersion: 3,
  });
  assert.equal((await denied.exited)[0], 1);
  records.push({
    name: "private-registry-and-symlink-refusal",
    outcome: "passed",
  });

  const chunker = spawn(probeBinary, ["chunks"], { env: environment });
  const chunks: Buffer[] = [];
  chunker.stdout.on("data", (data) => chunks.push(data));
  assert.equal((await once(chunker, "exit"))[0], 0);
  let bytes = Buffer.concat(chunks);
  const pieces: Buffer[] = [];
  let sequence = 0;
  let expectedBytes = 0;
  let decoded: ReturnType<typeof receiveNativePacket>;
  const chunkErrors: string[] = [];
  while (bytes.length) {
    const size = bytes.readUInt32LE();
    assert.ok(size <= 1024 * 1024);
    const packet = JSON.parse(bytes.subarray(4, size + 4).toString());
    assert.equal(packet.type, "cdp_chunk");
    assert.ok(
      !Object.hasOwn(packet, "sessionId"),
      "session absence matches the extension's decoded-envelope identity check",
    );
    assert.equal(packet.sequence, sequence++);
    expectedBytes = packet.bytes;
    pieces.push(Buffer.from(packet.data, "base64"));
    decoded = receiveNativePacket(packet, (_packet, message) =>
      chunkErrors.push(message),
    );
    bytes = bytes.subarray(size + 4);
  }
  assert.ok(sequence > 1);
  assert.equal(Buffer.concat(pieces).length, expectedBytes);
  assert.deepEqual(chunkErrors, []);
  assert.deepEqual(
    decoded,
    JSON.parse(Buffer.concat(pieces).toString()),
    "the shipped extension decoder accepts Rust chunks",
  );
  assert.equal(
    JSON.parse(Buffer.concat(pieces).toString()).message.params.payload,
    "λ".repeat(700_000),
  );
  records.push({ name: "native-v2-chunking", outcome: "passed" });

  assert.equal((await probe("crash", endpoint.id)).outcome, "passed");
  records.push({
    name: "crash-uncertainty-and-stale-record",
    outcome: "passed",
  });
  const restarted = new NativePeer();
  hosts.push(restarted);
  const fresh = await restarted.hello("restarted-fixture");
  assert.notEqual(fresh.token, endpoint.token);
  assert.equal(await status(fresh, endpoint.token), 403);
  await restarted.stop();
  await assert.rejects(
    stat(resolve(registryDirectory, `${restarted.child.pid}.json`)),
    { code: "ENOENT" },
  );
  records.push({
    name: "restart-credential-and-exit-cleanup",
    outcome: "passed",
  });

  for (const header of [
    Buffer.alloc(4),
    Buffer.from([1, 0, 0, 5]),
    Buffer.from([20, 0, 0, 0]),
  ]) {
    const invalid = new NativePeer();
    hosts.push(invalid);
    invalid.child.stdin.end(header);
    assert.equal((await invalid.exited)[0], 1);
  }
  const invalidJson = new NativePeer();
  hosts.push(invalidJson);
  invalidJson.child.stdin.end(
    Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from("{")]),
  );
  assert.equal((await invalidJson.exited)[0], 1);
  records.push({
    name: "native-invalid-and-truncated-frames",
    outcome: "passed",
  });
  for (const peer of hosts) await peer.stop();
  const telemetry = (
    await Promise.all(
      hosts.map((host) => readFile(host.traceFile, "utf8").catch(() => "")),
    )
  ).join("\n");
  for (const value of [
    canary,
    endpoint.token,
    fresh.token,
    "Runtime.evaluate",
    "private-profile",
  ])
    assert.ok(
      !telemetry.includes(value),
      "telemetry excludes browser payloads and credentials",
    );
  assert.ok(telemetry.includes("browser_host_ready"));
  records.push({ name: "telemetry-content-privacy", outcome: "passed" });
  outcome = "passed";
} finally {
  for (const host of hosts) await host.stop();
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        records,
        contract: "BrowserTransport-v1",
        fixture: "framed-extension-peer",
        vmOnly: true,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, scenarios: records.length, artifact }));
}
