// Chrome limits each native-host -> extension message to 1 MiB. Large CDP upload
// requests are assembled once, before any command is dispatched to the tab.
export type NativePacket = {
  type: string;
  cleanupId?: string;
  resource?: Record<string, unknown>;
  clientId: string;
  message?: {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  };
  tabId?: number;
  taskId?: string;
  taskIds?: string[];
  /** "policy" packets: the user's blocked website patterns. */
  blockedSites?: string[];
  rustPolicy?: boolean;
  rules?: unknown;
  clientIds?: string[];
  transferId?: string;
  messageId?: number;
  sessionId?: string;
  sequence?: number;
  total?: number;
  bytes?: number;
  data?: string;
};
type Assembly = {
  packet: NativePacket;
  chunks: Uint8Array[];
  received: number;
  timer: ReturnType<typeof setTimeout>;
};
const assembling = new Map<string, Assembly>();
const finished = new Map<string, number>();
const maxMessage = 80 * 1024 * 1024;
const maxBuffered = 128 * 1024 * 1024;
const chunkSize = 384 * 1024;
export function dropNativeChunks(client?: string) {
  for (const [key, value] of assembling) {
    if (client !== undefined && value.packet.clientId !== client) continue;
    clearTimeout(value.timer);
    assembling.delete(key);
    finished.set(key, Date.now());
  }
}
export function receiveNativePacket(
  packet: NativePacket,
  error: (packet: NativePacket, message: string) => void,
): NativePacket | undefined {
  if (packet.type !== "cdp_chunk") return packet;
  const key = `${packet.clientId}:${packet.transferId}`;
  for (const [entry, time] of finished)
    if (Date.now() - time > 60000) finished.delete(entry);
  while (finished.size > 4096) {
    const oldest = finished.keys().next().value;
    if (oldest === undefined) break;
    finished.delete(oldest);
  }
  if (finished.has(key)) return;
  const reject = (message: string) => {
    const assembly = assembling.get(key);
    if (assembly) clearTimeout(assembly.timer);
    assembling.delete(key);
    finished.set(key, Date.now());
    error(
      assembly?.packet ?? packet,
      `native_message_invalid: ${message}; nothing was dispatched`,
    );
  };
  if (
    !packet.clientId ||
    !packet.transferId ||
    !Number.isInteger(packet.messageId) ||
    !Number.isInteger(packet.sequence) ||
    !Number.isInteger(packet.total) ||
    !Number.isInteger(packet.bytes) ||
    typeof packet.data !== "string" ||
    packet.data.length > 524288 ||
    (packet.bytes ?? 0) < 1 ||
    (packet.bytes ?? 0) > maxMessage ||
    packet.total !== Math.ceil((packet.bytes ?? 0) / chunkSize)
  ) {
    reject("Invalid chunk envelope");
    return;
  }
  let assembly = assembling.get(key);
  if (!assembly) {
    const reserved = [...assembling.values()].reduce(
      (size, value) => size + (value.packet.bytes ?? 0),
      0,
    );
    if (
      packet.sequence !== 0 ||
      assembling.size >= 4 ||
      reserved + (packet.bytes ?? 0) > maxBuffered
    ) {
      reject("Missing first chunk or assembly capacity reached");
      return;
    }
    assembly = {
      packet,
      chunks: [],
      received: 0,
      timer: setTimeout(() => reject("Chunk assembly expired"), 15000),
    };
    assembling.set(key, assembly);
  }
  if (
    assembly.packet.bytes !== packet.bytes ||
    assembly.packet.total !== packet.total ||
    assembly.packet.messageId !== packet.messageId ||
    assembly.packet.sessionId !== packet.sessionId ||
    packet.sequence !== assembly.chunks.length
  ) {
    reject("Out-of-order or mismatched chunk");
    return;
  }
  try {
    const data = Uint8Array.from(atob(packet.data), (value) =>
      value.charCodeAt(0),
    );
    const expected = Math.min(
      chunkSize,
      (packet.bytes ?? 0) - assembly.received,
    );
    if (data.length !== expected) {
      reject("Incorrect chunk size");
      return;
    }
    assembly.chunks.push(data);
    assembly.received += data.length;
    if (assembly.chunks.length !== packet.total) return;
    clearTimeout(assembly.timer);
    assembling.delete(key);
    finished.set(key, Date.now());
    const bytes = new Uint8Array(assembly.received);
    let offset = 0;
    for (const chunk of assembly.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const decoded = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as NativePacket;
    if (
      decoded.type !== "cdp" ||
      decoded.clientId !== packet.clientId ||
      decoded.message?.id !== packet.messageId ||
      decoded.message?.sessionId !== packet.sessionId
    )
      throw new Error("Reassembled request identity changed");
    return decoded;
  } catch {
    reject("Invalid encoded request");
    return;
  }
}
