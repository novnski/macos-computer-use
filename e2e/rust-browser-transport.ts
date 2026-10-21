// VM-only process E2E: the real Rust native host, a framed extension peer and the public Rust
// BrowserTransport caller. Failure inventory lives in docs/features/rust-browser-transport.md.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  chmod,
  link,
  mkdir,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { WebSocket } from "ws";
import { receiveNativePacket } from "../extension/native-transport.js";
import { callerWireFailures } from "./rust-browser-transport-client";
import {
  type Endpoint,
  oversizedClientFrame,
  rawStatus,
  status,
} from "./rust-browser-transport-http";
import { profileOwnerListener } from "./rust-browser-transport-profile";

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
  taskId?: string;
  tabId?: number;
  message: CdpMessage;
};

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
    if (probe === "lag-event")
      reply({ method: "Target.probeEvent", params: { tabId: scope.tabId } });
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
    try {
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
    } catch (error) {
      this.child.kill("SIGKILL");
      await this.exited;
      throw error;
    }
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
  try {
    const [exit] = await once(child, "exit", {
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(exit, 0, `Rust public caller completed: ${stderr}`);
    return JSON.parse(output);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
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
  await oversizedClientFrame(endpoint);
  records.push({ name: "websocket-frame-header-bound", outcome: "passed" });
  for (const name of await callerWireFailures(registryDirectory, probe))
    records.push({ name, outcome: "passed" });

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

  // The extension's native reader stalls with a real pipe, so later commands remain queued.
  const stalled = new WebSocket(
    `ws://127.0.0.1:${endpoint.port}/cdp?tabId=51`,
    {
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        "x-macos-computer-use-task": "queued-close-e2e",
      },
    },
  );
  await once(stalled, "open");
  const stalledScope = await host.packet(
    (packet) => packet.type === "scope" && packet.tabId === 51,
  );
  host.child.stdout.pause();
  try {
    for (let id = 1; id <= 16; id++)
      stalled.send(
        JSON.stringify({
          id,
          method: "Browser.getVersion",
          params: { probe: `queued-close-${id}`, padding: "x".repeat(60_000) },
        }),
      );
    const closed = once(stalled, "close", {
      signal: AbortSignal.timeout(5000),
    });
    stalled.close();
    await closed;
  } finally {
    host.child.stdout.resume();
    stalled.terminate();
  }
  // The FIFO disconnect packet proves the writer has considered all earlier queued packets.
  await host.packet(
    (packet) =>
      packet.type === "disconnect" && packet.clientId === stalledScope.clientId,
  );
  assert.ok(
    !host.packets.some(
      (packet) =>
        packet.type === "cdp" &&
        packet.clientId === stalledScope.clientId &&
        packet.message.params.probe === "queued-close-16",
    ),
    "a closed client's queued commands are discarded before the native write",
  );
  records.push({ name: "closed-client-native-queue", outcome: "passed" });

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
  await profileOwnerListener(isolatedEndpoint, isolated);
  records.push({
    name: "profile-owner-listener-and-cleanup",
    outcome: "passed",
  });

  const recordPath = resolve(registryDirectory, `${host.child.pid}.json`);
  await chmod(recordPath, 0o644);
  assert.ok(
    !(await probe("discover", "transport-e2e")).endpoints.some(
      (entry: Endpoint) => entry.id === endpoint.id,
    ),
  );
  await chmod(recordPath, 0o600);
  const hardlinkPath = resolve(registryDirectory, "hardlink.json");
  await link(recordPath, hardlinkPath);
  assert.ok(
    !(await probe("discover", "transport-e2e")).endpoints.some(
      (entry: Endpoint) => entry.id === endpoint.id,
    ),
  );
  await unlink(hardlinkPath);
  const originalRecord = await readFile(recordPath, "utf8");
  await writeFile(
    recordPath,
    JSON.stringify({
      ...JSON.parse(originalRecord),
      id: "reused-pid-instance",
    }),
  );
  assert.ok(
    !(await probe("discover", "transport-e2e")).endpoints.some(
      (entry: Endpoint) => entry.pid === endpoint.pid,
    ),
    "a live PID and valid credential do not replace instance identity proof",
  );
  await writeFile(recordPath, originalRecord);
  await chmod(registryDirectory, 0o755);
  assert.deepEqual((await probe("discover", "transport-e2e")).endpoints, []);
  await chmod(registryDirectory, 0o700);
  const fifoPath = resolve(registryDirectory, `${process.pid}.json`);
  const fifo = spawn("/usr/bin/mkfifo", ["-m", "600", fifoPath]);
  assert.equal((await once(fifo, "exit"))[0], 0);
  try {
    assert.ok(
      (await probe("discover", "transport-e2e")).endpoints.some(
        (entry: Endpoint) => entry.id === endpoint.id,
      ),
      "a FIFO record cannot block discovery of the healthy host",
    );
  } finally {
    await unlink(fifoPath);
  }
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
    name: "private-registry-file-types-links-and-identity",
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
  const fresh = await restarted.hello(endpoint.id);
  assert.notEqual(fresh.token, endpoint.token);
  assert.equal(await status(fresh, endpoint.token), 403);
  assert.deepEqual(
    (await probe("discover", "transport-e2e")).endpoints.filter(
      (entry: Endpoint) => entry.id === endpoint.id,
    ),
    [{ pid: fresh.pid, id: fresh.id }],
    "the same extension instance is rediscovered only with the fresh host credential",
  );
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
  const cleanup = await Promise.allSettled(hosts.map((host) => host.stop()));
  const cleanupFailed = cleanup.some((result) => result.status === "rejected");
  if (cleanupFailed) outcome = "failed";
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        records,
        contract: "BrowserTransport-v1",
        fixture: "framed-extension-peer",
        vmOnly: true,
        cleanup: cleanupFailed ? "failed" : "passed",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, scenarios: records.length, artifact }));
  if (cleanupFailed) process.exitCode = 1;
}
