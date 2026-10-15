import { AsyncLocalStorage } from "node:async_hooks";
import type { Domain } from "node:domain";
import { readFile } from "node:fs/promises";
import repl from "node:repl";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { createCua, documentation, type Output } from "./cua.js";

let output: Output[] = [];
let requestId = 0;
const pending = new Map<
  number,
  {
    resolve: (value: Record<string, unknown>) => void;
    reject: (reason: Error) => void;
  }
>();
const emit = (item: Output) => output.push(item);
const cua = createCua(
  (method, args = {}) =>
    new Promise((resolve, reject) => {
      const id = ++requestId;
      pending.set(id, { resolve, reject });
      process.send?.({ type: "native", id, method, args });
    }),
  emit,
);
const evaluation = new AsyncLocalStorage<number>();
let active:
  | { id: number; finish: (error: Error | null, value?: unknown) => void }
  | undefined;
function createRuntime() {
  const server = repl.start({
    input: new PassThrough(),
    output: new PassThrough(),
    terminal: false,
    ignoreUndefined: true,
    useGlobal: false,
  });
  // Node's default evaluator reports throws/rejected awaits to its domain,
  // not the eval callback. Keep this compatibility adapter local and E2E-tested.
  const domain = (server as typeof server & { _domain?: Domain })._domain;
  if (!domain)
    throw new Error("Unsupported Node REPL error routing; use Node 22–25");
  domain.on("error", (error: Error) => {
    if (active && evaluation.getStore() === active.id) active.finish(error);
  });
  return server;
}
let runtime = createRuntime();
let needsDocumentation = false;
function installContext() {
  runtime.context.cua = cua;
  runtime.context.nodeRepl = {
    write(value: unknown) {
      emit({
        type: "text",
        text:
          typeof value === "string"
            ? value
            : inspect(value, { depth: 8, maxArrayLength: 200 }),
      });
    },
    async emitImage(
      value: Uint8Array | string | { bytes: Uint8Array; mimeType?: string },
    ) {
      let bytes: Uint8Array;
      let mimeType = "image/png";
      if (typeof value === "string") {
        if (value.startsWith("file:"))
          bytes = await readFile(fileURLToPath(value));
        else {
          const match = value.match(
            /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]+)$/,
          );
          if (!match)
            throw new TypeError(
              "emitImage expects image bytes or a data/file URL",
            );
          mimeType = match[1];
          bytes = Buffer.from(match[2], "base64");
        }
      } else if (ArrayBuffer.isView(value))
        bytes = new Uint8Array(
          value.buffer,
          value.byteOffset,
          value.byteLength,
        );
      else {
        bytes = value.bytes;
        mimeType = value.mimeType ?? mimeType;
      }
      if (
        !ArrayBuffer.isView(bytes) ||
        bytes.byteLength === 0 ||
        bytes.byteLength > 16 * 1024 * 1024
      )
        throw new TypeError("Image must contain 1 byte to 16 MiB");
      const data = Buffer.from(bytes);
      if (data[0] === 0xff && data[1] === 0xd8) mimeType = "image/jpeg";
      else if (data.toString("ascii", 0, 4) === "RIFF") mimeType = "image/webp";
      else if (data.toString("ascii", 0, 3) === "GIF") mimeType = "image/gif";
      emit({ type: "image", data: data.toString("base64"), mimeType });
    },
  };
  runtime.context.console = {
    log: runtime.context.nodeRepl.write,
    info: runtime.context.nodeRepl.write,
    error: runtime.context.nodeRepl.write,
    warn: runtime.context.nodeRepl.write,
  };
}
installContext();
process.on(
  "message",
  (message: {
    type: string;
    id: number;
    code?: string;
    ok?: boolean;
    result?: Record<string, unknown>;
    error?: string;
  }) => {
    if (message.type === "reset") {
      runtime.close();
      runtime = createRuntime();
      needsDocumentation = true;
      installContext();
      output = [];
      process.send?.({
        type: "result",
        id: message.id,
        content: [
          {
            type: "text",
            text: "JavaScript runtime reset. Existing apps and browser tabs remain open.",
          },
        ],
      });
      return;
    }
    if (message.type === "native_result") {
      const item = pending.get(message.id);
      pending.delete(message.id);
      if (message.ok) item?.resolve(message.result ?? {});
      else item?.reject(new Error(message.error));
      return;
    }
    if (message.type !== "eval" || typeof message.code !== "string") return;
    output = [];
    if (needsDocumentation) {
      emit({ type: "text", text: documentation });
      needsDocumentation = false;
    }
    const id = message.id;
    const finish = (error: Error | null, result?: unknown) => {
      if (active?.id !== id) return;
      active = undefined;
      if (error)
        emit({ type: "text", text: `${error.name}: ${error.message}` });
      else if (output.length === 0 && result !== undefined)
        emit({ type: "text", text: inspect(result, { depth: 4 }) });
      process.send?.({
        type: "result",
        id,
        isError: Boolean(error),
        content: output,
      });
    };
    active = { id, finish };
    evaluation.run(id, () =>
      runtime.eval(`${message.code}\n`, runtime.context, "cua_repl", finish),
    );
  },
);
process.on("disconnect", () => {
  runtime.close();
  process.exit(0);
});
