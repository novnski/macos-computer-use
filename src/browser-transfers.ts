import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright-core";
import WebSocket from "ws";

type Endpoint = { port: number; token: string; protocolVersion?: number };
type Packet = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
};
type Metadata = {
  id: string;
  url: string;
  filename?: string;
  disposition?: string;
  expectedBytes?: number;
  source: string;
  maxBytes: number;
};
const maxBytes = 64 * 1024 * 1024;
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
};

class TransferChannel {
  private readonly socket: WebSocket;
  private readonly opened = deferred<void>();
  private readonly pending = new Map<
    number,
    ReturnType<typeof deferred<Record<string, unknown>>>
  >();
  private nextId = 0;
  private ended?: Error;
  constructor(
    endpoint: Endpoint,
    tabId: string,
    task: string,
    event: (method: string, params: Record<string, unknown>) => void,
    lost: (error: Error) => void,
  ) {
    this.socket = new WebSocket(
      `ws://127.0.0.1:${endpoint.port}/?tabId=${encodeURIComponent(tabId)}`,
      {
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "x-macos-computer-use-task": task,
        },
      },
    );
    this.socket.on("open", () => this.opened.resolve());
    const fail = (error: Error) => {
      if (this.ended) return;
      this.ended = error;
      this.opened.reject(error);
      for (const item of this.pending.values()) item.reject(error);
      this.pending.clear();
      lost(error);
    };
    this.socket.on("close", () =>
      fail(
        new Error(
          "download_interrupted: Download connection closed; no automatic replay",
        ),
      ),
    );
    this.socket.on("error", fail);
    this.socket.on("message", (data) => {
      try {
        const packet = JSON.parse(data.toString()) as Packet;
        if (packet.id !== undefined) {
          const item = this.pending.get(packet.id);
          this.pending.delete(packet.id);
          if (packet.error) item?.reject(new Error(packet.error.message));
          else item?.resolve(packet.result ?? {});
        } else if (packet.method) event(packet.method, packet.params ?? {});
      } catch {
        fail(new Error("download_protocol_error: Invalid download response"));
        this.close();
      }
    });
  }
  async request(method: string, params: Record<string, unknown>) {
    await this.opened.promise;
    if (this.ended) throw this.ended;
    const id = ++this.nextId;
    const reply = deferred<Record<string, unknown>>();
    this.pending.set(id, reply);
    this.socket.send(JSON.stringify({ id, method, params }));
    return reply.promise;
  }
  close() {
    this.socket.terminate();
  }
}

function safeFilename(metadata: Metadata): string {
  const disposition = metadata.disposition ?? "";
  let name = metadata.filename;
  const encoded = /filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(
    disposition,
  )?.[1];
  if (!name && encoded) {
    try {
      name = decodeURIComponent(encoded.trim());
    } catch {}
  }
  if (!name) {
    const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(disposition)?.[1];
    name =
      quoted?.replace(/\\(.)/g, "$1") ??
      /filename\s*=\s*([^;]+)/i.exec(disposition)?.[1]?.trim();
  }
  if (!name && /^https?:/.test(metadata.url)) {
    try {
      name = decodeURIComponent(
        new URL(metadata.url).pathname.split("/").at(-1) ?? "",
      );
    } catch {}
  }
  name = Array.from((name || "download").normalize("NFC"), (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 || "/\\:".includes(character)
      ? "_"
      : character;
  })
    .join("")
    .replace(/^\.+/, "_")
    .trim();
  const characters = Array.from(name);
  while (Buffer.byteLength(name) > 180) {
    characters.pop();
    name = characters.join("");
  }
  return !name || name === ".download.json" ? "download" : name;
}

export class SavedDownload {
  private deleted = false;
  constructor(
    private readonly file: string,
    private readonly info: Metadata,
    private readonly filename: string,
    private readonly owningPage: Page,
    private readonly permit: () => void,
  ) {}
  url() {
    return this.info.url;
  }
  suggestedFilename() {
    return this.filename;
  }
  page() {
    return this.owningPage;
  }
  async path() {
    this.permit();
    if (this.deleted) throw new Error("download_deleted: File was deleted");
    return this.file;
  }
  async failure() {
    this.permit();
    return null;
  }
  async cancel() {
    this.permit();
  } // waitForEvent resolves only once the artifact is complete.
  async delete() {
    this.permit();
    await rm(this.file, { force: true });
    this.deleted = true;
  }
  async createReadStream() {
    return createReadStream(await this.path());
  }
  async saveAs(path: string) {
    const source = await this.path();
    const destination = resolve(path);
    const temporary = `${destination}.macos-computer-use-${randomUUID()}.partial`;
    try {
      await copyFile(source, temporary);
      this.permit();
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

export class BrowserTransfers {
  private current?: {
    ready: ReturnType<typeof deferred<void>>;
    cancel: (error: Error) => void;
  };
  constructor(
    private readonly endpoint: () => Promise<Endpoint>,
    private readonly tabId: string,
    private readonly task: string,
    private readonly permit: () => void,
    private readonly page: () => Page,
  ) {}
  ready() {
    return this.current?.ready.promise ?? Promise.resolve();
  }
  pending() {
    return this.current !== undefined;
  }
  interrupt() {
    this.current?.cancel(
      new Error(
        "download_interrupted: Tab connection closed; no automatic replay",
      ),
    );
  }
  wait(
    options: { timeout?: number; timeoutMs?: number; predicate?: unknown } = {},
  ): Promise<SavedDownload> {
    this.permit();
    if (this.current)
      return Promise.reject(
        new Error("download_busy: This tab already has a pending download"),
      );
    if (options.predicate !== undefined || typeof options === "function")
      return Promise.reject(
        new Error(
          "download_options: Download waits accept a bounded timeout, not a predicate",
        ),
      );
    const timeout = options.timeout ?? options.timeoutMs ?? 30000;
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 120000)
      return Promise.reject(
        new Error(
          "download_timeout_invalid: Use a timeout from 1 to 120000 ms",
        ),
      );
    const ready = deferred<void>();
    const aborted = deferred<never>();
    let cancelled: Error | undefined;
    const state = {
      ready,
      cancel: (error: Error) => {
        cancelled ??= error;
        ready.reject(error);
        aborted.reject(error);
      },
    };
    this.current = state;
    const check = () => {
      if (cancelled) throw cancelled;
      this.permit();
    };
    let channel: TransferChannel | undefined;
    let artifact: string | undefined;
    let published = false;
    const timer = setTimeout(
      () =>
        state.cancel(
          new Error(
            "download_timeout: Download did not complete in time; no automatic replay",
          ),
        ),
      timeout,
    );
    const started = deferred<Metadata>();
    const work = (async () => {
      const endpoint = await this.endpoint();
      check();
      if ((endpoint.protocolVersion ?? 1) < 2)
        throw new Error(
          "extension_update_required: Reload the macOS Computer Use MCP extension before collecting downloads; nothing was armed",
        );
      channel = new TransferChannel(
        endpoint,
        this.tabId,
        this.task,
        (method, params) => {
          if (method === "MacOSComputerUse.downloadReady")
            started.resolve(params as Metadata);
          if (method === "MacOSComputerUse.downloadError")
            state.cancel(new Error(String(params.message)));
        },
        state.cancel,
      );
      await channel.request("MacOSComputerUse.downloadArm", {
        tabId: Number(this.tabId),
        timeoutMs: timeout,
      });
      check();
      ready.resolve();
      const metadata = await Promise.race([started.promise, aborted.promise]);
      check();
      const chunks: Buffer[] = [];
      let size = 0;
      while (true) {
        const chunk = await channel.request("MacOSComputerUse.downloadRead", {
          tabId: Number(this.tabId),
          id: metadata.id,
        });
        check();
        if (typeof chunk.data !== "string")
          throw new Error("download_protocol_error: Missing body chunk");
        const bytes = Buffer.from(
          chunk.data,
          chunk.base64Encoded === true ? "base64" : "utf8",
        );
        size += bytes.length;
        if (size > maxBytes)
          throw new Error("download_too_large: Download exceeds 64 MiB");
        chunks.push(bytes);
        if (chunk.eof === true) break;
      }
      if (
        metadata.expectedBytes !== undefined &&
        size !== metadata.expectedBytes
      )
        throw new Error(
          "download_incomplete: Received size differs from Content-Length",
        );
      const data = Buffer.concat(chunks, size);
      const sha256 = createHash("sha256").update(data).digest("hex");
      const filename = safeFilename(metadata);
      artifact = resolve(
        process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR ?? "artifacts/downloads",
        `download-${randomUUID()}`,
      );
      await mkdir(artifact, { recursive: true, mode: 0o700 });
      check();
      const temporary = resolve(artifact, ".body.partial");
      const final = resolve(artifact, filename);
      await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
      check();
      const actual = await readFile(temporary);
      check();
      if (
        (await stat(temporary)).size !== size ||
        createHash("sha256").update(actual).digest("hex") !== sha256
      )
        throw new Error("download_write_failed: Saved bytes did not verify");
      await rename(temporary, final);
      check();
      await writeFile(
        resolve(artifact, ".download.json"),
        JSON.stringify(
          {
            source: metadata.source,
            url: metadata.url,
            filename,
            bytes: size,
            sha256,
            completedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        { flag: "wx", mode: 0o600 },
      );
      check();
      // Release the paused response and any Blob hook before declaring the result complete.
      await channel.request("MacOSComputerUse.downloadCancel", {
        tabId: Number(this.tabId),
      });
      check();
      published = true;
      return new SavedDownload(
        final,
        metadata,
        filename,
        this.page(),
        this.permit,
      );
    })();
    void work.catch((error) => ready.reject(error));
    return Promise.race([work, aborted.promise]).finally(async () => {
      clearTimeout(timer);
      if (!published && channel) {
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          channel
            .request("MacOSComputerUse.downloadCancel", {
              tabId: Number(this.tabId),
            })
            .catch(() => {}),
          new Promise<void>((done) => {
            cleanupTimer = setTimeout(done, 2000);
          }),
        ]);
        clearTimeout(cleanupTimer);
      }
      channel?.close();
      // Wait for a pending filesystem operation to observe cancellation before cleanup.
      if (!published) {
        cancelled ??= new Error("download_cancelled: Collector ended");
        await work.catch(() => {});
        if (artifact) await rm(artifact, { recursive: true, force: true });
      }
      if (this.current === state) this.current = undefined;
    });
  }
}
