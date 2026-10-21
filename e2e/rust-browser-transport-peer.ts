import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { type Endpoint, status } from "./rust-browser-transport-http";

type CdpMessage = {
  id: number;
  method: string;
  params: { probe?: string; [name: string]: unknown };
};

export type NativePacket = {
  type: string;
  clientId: string;
  taskId?: string;
  tabId?: number;
  message: CdpMessage;
};

export type NativePeerConfig = {
  hostBinary: string;
  privateDirectory: string;
  registryDirectory: string;
  environment: NodeJS.ProcessEnv;
  canary: string;
};

function frame(packet: unknown) {
  const data = Buffer.from(JSON.stringify(packet));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header, data]);
}

export class NativePeer extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<[number | null, NodeJS.Signals | null]>;
  readonly packets: NativePacket[] = [];
  readonly scopes = new Map<string, NativePacket>();
  readonly delayed = new Map<string, CdpMessage[]>();
  readonly traceFile: string;
  stderr = "";
  buffered = Buffer.alloc(0);
  endpoint?: Endpoint;
  private spawned = false;
  private startupError?: Error;
  private outputError?: Error;
  private outputPaused = false;
  private outputResume?: () => void;

  constructor(
    private readonly config: NativePeerConfig,
    extra: NodeJS.ProcessEnv = {},
  ) {
    super();
    this.traceFile = resolve(
      config.privateDirectory,
      `trace-${randomUUID()}.jsonl`,
    );
    this.child = spawn(config.hostBinary, [], {
      env: {
        ...config.environment,
        ...extra,
        MACOS_COMPUTER_USE_TRACE_FILE: this.traceFile,
      },
    });
    this.child.stdin.on("error", () => {});
    this.child.once("spawn", () => {
      this.spawned = true;
    });
    this.exited = new Promise((accept) => {
      this.child.once("error", (error) => {
        this.startupError = error;
        const code = (error as NodeJS.ErrnoException).code ?? "unknown";
        this.stderr += `browser_host_start_failed:${code}`;
        accept([null, null]);
      });
      this.child.once("exit", (code, signal) => accept([code, signal]));
    });
    this.child.stderr.on("data", (bytes) => {
      this.stderr += bytes;
    });
    void this.readOutput().catch((error) => {
      this.outputError =
        error instanceof Error ? error : new Error(String(error));
      if (this.listenerCount("error")) this.emit("error", this.outputError);
    });
  }

  private consumeOutput(bytes: Buffer) {
    this.buffered = Buffer.concat([this.buffered, bytes]);
    while (this.buffered.length >= 4) {
      const size = this.buffered.readUInt32LE();
      assert.ok(
        size > 0 && size <= 1024 * 1024,
        "every native frame fits Chrome's limit",
      );
      if (this.buffered.length < size + 4) break;
      const packet = JSON.parse(this.buffered.subarray(4, size + 4).toString());
      this.buffered = this.buffered.subarray(size + 4);
      this.packets.push(packet);
      this.emit("packet", packet);
      this.route(packet);
    }
  }

  private async readOutput() {
    for await (const bytes of this.child.stdout) {
      while (this.outputPaused)
        await new Promise<void>((accept) => {
          this.outputResume = accept;
        });
      this.consumeOutput(Buffer.from(bytes));
    }
  }

  pauseOutput() {
    this.outputPaused = true;
  }

  resumeOutput() {
    this.outputPaused = false;
    this.outputResume?.();
    this.outputResume = undefined;
  }

  private async started() {
    if (this.startupError) throw this.startupError;
    if (!this.spawned) await once(this.child, "spawn");
    if (this.startupError) throw this.startupError;
  }

  send(packet: unknown) {
    this.child.stdin.write(frame(packet));
  }

  route(packet: NativePacket) {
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
      reply({
        id: message.id,
        error: { code: -32042, message: this.config.canary },
      });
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

  async packet(
    predicate: (packet: NativePacket) => boolean,
    label = "native packet",
  ): Promise<NativePacket> {
    if (this.outputError) throw this.outputError;
    let cursor = 0;
    const abort = AbortSignal.timeout(5000);
    try {
      for (;;) {
        const existing = this.packets.slice(cursor).find(predicate);
        if (existing) return existing;
        cursor = this.packets.length;
        await once(this, "packet", { signal: abort });
      }
    } catch (error) {
      if (this.outputError) throw this.outputError;
      const counts: Record<string, number> = {};
      for (const packet of this.packets)
        counts[packet.type] = (counts[packet.type] ?? 0) + 1;
      const lifecycle = this.packets
        .filter(
          (packet) => packet.type === "scope" || packet.type === "disconnect",
        )
        .map((packet) => ({
          type: packet.type,
          tabId: packet.tabId,
          client: packet.clientId?.slice(-8),
        }));
      throw new Error(
        `${label} wait exceeded 5 seconds after ${JSON.stringify({ counts, lifecycle })}`,
        { cause: error },
      );
    }
  }

  async hello(id: string) {
    await this.started();
    const bytes = frame({
      type: "hello",
      instanceId: id,
      name: `Chromium λ ${this.config.canary}`,
      protocolVersion: 3,
    });
    for (const byte of bytes.subarray(0, 4))
      this.child.stdin.write(Buffer.from([byte]));
    this.child.stdin.write(bytes.subarray(4, 17));
    this.child.stdin.write(bytes.subarray(17));
    await this.packet((packet) => packet.type === "ready", "native ready");
    this.endpoint = JSON.parse(
      await readFile(
        resolve(this.config.registryDirectory, `${this.child.pid}.json`),
        "utf8",
      ),
    );
    assert.equal(
      (
        await stat(
          resolve(this.config.registryDirectory, `${this.child.pid}.json`),
        )
      ).mode & 0o777,
      0o600,
    );
    return this.endpoint as Endpoint;
  }

  async stop() {
    this.resumeOutput();
    if (this.startupError) {
      await this.exited;
      return;
    }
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
