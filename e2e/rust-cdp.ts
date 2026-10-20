// Minimal read-only CDP and pointer-read helpers for Rust native-input E2Es.
import { execFileSync } from "node:child_process";

export function readHardwarePointer() {
  const [x, y] = execFileSync(
    "xcrun",
    [
      "swift",
      "-e",
      'import CoreGraphics; let p = CGEvent(source: nil)!.location; print("\\(p.x) \\(p.y)")',
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(" ")
    .map(Number);
  return { x, y };
}

export class RustCdp {
  private id = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  private constructor(private socket: WebSocket) {
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      const waiter =
        data.id === undefined ? undefined : this.pending.get(data.id);
      if (!waiter) return;
      this.pending.delete(data.id);
      if (data.error) waiter.reject(new Error(JSON.stringify(data.error)));
      else waiter.resolve(data.result);
    };
  }

  static open(url: string) {
    return new Promise<RustCdp>((resolveOpen, rejectOpen) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resolveOpen(new RustCdp(socket));
      socket.onerror = () =>
        rejectOpen(new Error(`CDP connect failed: ${url}`));
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ) {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise<T>((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectSend(new Error(`CDP timeout: ${method}`));
      }, 5_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveSend(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectSend(error);
        },
      });
    });
  }

  close() {
    this.socket.close();
  }
}
