import WebSocket from "ws";

export type CdpEvent = { method: string; params: Record<string, unknown> };
type Pending = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const closeReasons: Record<number, string> = {
  4001: "operator_paused",
  4002: "app_stopped_by_user",
};

/**
 * One more extension client on a single tab: commands go to the tab's debugger session and every
 * event Chrome emits for the tab arrives here too. Traces, network capture and recordings use it
 * because the per-command RPC path has no events and Playwright's own session hides them.
 * The native host closes it on Pause (4001) and per-app Stop (4002); any close fails every
 * pending command and tells the owners, who then fail closed.
 */
export class TabCdpClient {
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private sessionId = "";
  closed?: string;

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data) => this.receive(data.toString()));
    socket.on("close", (code, reason) =>
      this.finish(
        closeReasons[code] ??
          (reason.toString() || `browser_connection_closed (${code})`),
      ),
    );
    socket.on("error", (error) => this.finish(String(error)));
  }

  static async open(
    endpoint: { port: number; token: string },
    tabId: string,
    taskId: string,
  ): Promise<TabCdpClient> {
    const socket = new WebSocket(
      `ws://127.0.0.1:${endpoint.port}/cdp?tabId=${encodeURIComponent(tabId)}`,
      {
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "x-macos-computer-use-task": taskId,
        },
        maxPayload: 256 * 1024 * 1024,
      },
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error("Browser extension connection timed out"));
      }, 10000);
      socket.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const client = new TabCdpClient(socket);
    try {
      // An extension loaded before the attach/detach serialization can still be finishing a
      // detach of this tab; that refusal is transient.
      let attached: Record<string, unknown> = {};
      for (let attempt = 0; ; attempt++) {
        try {
          attached = await client.send("Target.attachToTarget", {
            targetId: tabId,
            flatten: true,
          });
          break;
        } catch (error) {
          if (
            attempt >= 5 ||
            !String(error).includes("Another debugger is already attached")
          )
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
      client.sessionId = String(attached.sessionId ?? "");
      if (!client.sessionId) throw new Error("The tab did not attach");
    } catch (error) {
      await client.close();
      throw error;
    }
    return client;
  }

  /** Sends to the attached tab session (browser-level before attach). */
  send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<Record<string, unknown>> {
    if (this.closed)
      return Promise.reject(new Error(`${this.closed}: ${method} not sent`));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        }),
      );
    });
  }

  on(listener: (event: CdpEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: (reason: string) => void) {
    if (this.closed) queueMicrotask(() => listener(this.closed as string));
    else this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async close() {
    if (this.socket.readyState === WebSocket.OPEN) {
      const done = new Promise<void>((resolve) =>
        this.socket.once("close", () => resolve()),
      );
      this.socket.close();
      await Promise.race([done, new Promise((r) => setTimeout(r, 2000))]);
    }
    this.finish("closed");
  }

  private receive(text: string) {
    let message: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: Record<string, unknown>;
      error?: { message?: string };
      sessionId?: string;
    };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error)
        entry.reject(new Error(message.error.message ?? "CDP error"));
      else entry.resolve(message.result ?? {});
      return;
    }
    if (
      message.method &&
      (!message.sessionId || message.sessionId === this.sessionId)
    )
      for (const listener of this.listeners)
        listener({ method: message.method, params: message.params ?? {} });
  }

  private finish(reason: string) {
    if (this.closed) return;
    this.closed = reason;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason}: the browser connection closed`));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(reason);
    this.closeListeners.clear();
    this.listeners.clear();
  }
}
