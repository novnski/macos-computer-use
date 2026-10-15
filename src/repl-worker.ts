import repl from "node:repl";
import { PassThrough } from "node:stream";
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
const createRuntime = () =>
  repl.start({
    input: new PassThrough(),
    output: new PassThrough(),
    terminal: false,
    ignoreUndefined: true,
    useGlobal: false,
  });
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
      value: Uint8Array | { bytes: Uint8Array; mimeType?: string },
    ) {
      const bytes = value instanceof Uint8Array ? value : value.bytes;
      const mimeType =
        value instanceof Uint8Array
          ? "image/png"
          : (value.mimeType ?? "image/png");
      emit({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType,
      });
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
    runtime.eval(
      `${message.code}\n`,
      runtime.context,
      "cua_repl",
      (error: Error | null, result: unknown) => {
        if (error)
          emit({ type: "text", text: `${error.name}: ${error.message}` });
        else if (output.length === 0 && result !== undefined)
          emit({ type: "text", text: inspect(result, { depth: 4 }) });
        process.send?.({
          type: "result",
          id: message.id,
          isError: Boolean(error),
          content: output,
        });
      },
    );
  },
);
process.on("disconnect", () => {
  runtime.close();
  process.exit(0);
});
