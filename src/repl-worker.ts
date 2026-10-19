import { AsyncLocalStorage } from "node:async_hooks";
import { Console } from "node:console";
import type { Domain } from "node:domain";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import repl from "node:repl";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { documentation, type Output } from "./cua.js";
import { validateImage } from "./images.js";
import { hoistDeclarations } from "./repl-hoist.js";
import {
  type CallbackCall,
  ServiceClient,
  type ServiceReply,
} from "./service-rpc.js";

let output: Output[] = [];
const namedOutput = new Map<string, number>();
const evaluation = new AsyncLocalStorage<number>();
let active:
  | {
      id: number;
      finish: (error: Error | null, value?: unknown) => void;
      backgroundErrors: number;
    }
  | undefined;
const emit = (item: Output) => {
  // Work scheduled by an earlier cell may still print; label it instead of attributing it here.
  const origin = evaluation.getStore();
  if (item.type === "text" && origin !== undefined && origin !== active?.id)
    output.push({
      ...item,
      text: `[output from an earlier cell] ${item.text}`,
    });
  else output.push(item);
};
const isArrayBuffer = (value: unknown): value is ArrayBuffer =>
  Object.prototype.toString.call(value) === "[object ArrayBuffer]";
function describe(error: unknown): string {
  // Node's REPL wraps incomplete input in a Recoverable error whose own message is empty.
  const original = (error as { err?: unknown } | null)?.err ?? error;
  if (original && typeof original === "object" && "message" in original)
    return `${(original as Error).name ?? "Error"}: ${(original as Error).message}`;
  return `Uncaught ${inspect(original)}`;
}
/** Errors from callbacks a cell scheduled (timers): reported, never the cell's own result. */
function background(error: unknown) {
  if (active && evaluation.getStore() === active.id) active.backgroundErrors++;
  emit({ type: "text", text: `[background error] ${describe(error)}` });
}
// Work a cell leaves running after it returned (timers, unawaited promises) must not act on apps
// or tabs: its outcome would never be reported or observed.
const fromCurrentCell = () => {
  const origin = evaluation.getStore();
  return origin === undefined || origin === active?.id;
};
// A scheduled callback (timer, browser event handler) that throws must not end the cell while the
// cell's own code keeps running (and acting) after its error was returned; report it instead.
function guarded(callback: unknown) {
  return typeof callback !== "function"
    ? callback
    : function (this: unknown, ...args: unknown[]) {
        try {
          const result = callback.apply(this, args);
          if (
            typeof (result as Promise<unknown> | undefined)?.then === "function"
          )
            (result as Promise<unknown>).then(undefined, background);
          return result;
        } catch (error) {
          background(error);
        }
      };
}
const service = new ServiceClient(
  (message) => process.send?.(message),
  () => (fromCurrentCell() ? active?.id : undefined),
  (id, fn) => evaluation.run(id, fn),
);
const cua = service.cua;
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
const runtime = createRuntime();
let needsDocumentation = process.argv.includes("--after-reset");
/**
 * The API guide is withheld from a failed cell (3,000 tokens next to a one-line error) and given
 * with the next successful cell that calls an entry point, where it normally comes, so other
 * cells' output stays their own (docs/features/tool-loop.md, section 2c).
 */
let owedDocumentation = false;
const withheldNote =
  "[The cua API guide is withheld from failed cells; it comes with the next successful cua.getApp() or cua.getState(), or call cua.rewriteDocumentation().]";
/**
 * A cell's text goes to the model whole, so it is capped (docs/features/tool-loop.md, section 2e):
 * a screenshot's bytes written out as text (549 KB, macOSWorld 5d72e772) spent an episode's budget
 * in one step. The API guide is not counted; images are not text.
 */
const textCap = 24 * 1024;
function capText(items: Output[], exempt: (item: Output) => boolean) {
  const counted = (item: Output) => item.type === "text" && !exempt(item);
  let total = 0;
  for (const item of items)
    if (counted(item))
      total += Buffer.byteLength((item as { text: string }).text);
  if (total <= textCap) return items;
  let left = textCap;
  let encoded = false;
  const kept: Output[] = [];
  for (const item of items) {
    if (!counted(item)) {
      kept.push(item);
      continue;
    }
    const text = (item as { text: string }).text;
    // Base64 (a long run mixing cases and digits), or bytes listed as numbers
    // (Array.from(png).join(), Object.keys(bytes)).
    const sample = text.slice(0, 20_000);
    const run = /[A-Za-z0-9+/]{4000}/.exec(sample)?.[0] ?? "";
    if (
      (/\d/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run)) ||
      /(?:\d{1,6}, ?){1000}/.test(sample)
    )
      encoded = true;
    if (left <= 0) continue;
    const bytes = Buffer.from(text);
    if (bytes.length <= left) {
      kept.push(item);
      left -= bytes.length;
      continue;
    }
    kept.push({
      type: "text",
      text: bytes
        .subarray(0, left)
        .toString("utf8")
        .replace(/\uFFFD$/, ""),
    });
    left = 0;
  }
  const hint = encoded
    ? " It looks like image or binary data: a screenshot reaches the model as an image (getScreenshot() emits it), and app.getPixel(x, y) reads one pixel's colour."
    : "";
  kept.push({
    type: "text",
    text: `[output truncated: ${total.toLocaleString("en-US")} bytes of text, the first ${textCap.toLocaleString("en-US")} shown. Write a summary (a count, a slice, the matches) instead, or save it to a file and read the part you need.${hint}]`,
  });
  return kept;
}
function installContext() {
  runtime.context.cua = cua;
  for (const name of ["setTimeout", "setInterval", "setImmediate"] as const) {
    const schedule = globalThis[name] as (...values: unknown[]) => unknown;
    runtime.context[name] = (callback: unknown, ...rest: unknown[]) =>
      schedule(guarded(callback), ...rest);
  }
  runtime.context.queueMicrotask = (callback: unknown) =>
    queueMicrotask(guarded(callback) as () => void);
  runtime.context.nodeRepl = {
    cwd: process.cwd(),
    homeDir: process.env.HOME ?? null,
    tmpDir: tmpdir(),
    env: Object.freeze(
      Object.fromEntries(
        ["PATH", "HOME", "LANG", "TMPDIR"].flatMap((key) =>
          process.env[key] === undefined ? [] : [[key, process.env[key]]],
        ),
      ),
    ),
    requestMeta: null,
    write(value: unknown, itemId?: string) {
      if (!active || !fromCurrentCell())
        throw new Error(
          "background_work_refused: output belongs to an expired cell",
        );
      if (itemId !== undefined && (typeof itemId !== "string" || !itemId))
        throw new TypeError("Output item ID must be a nonempty string");
      const item: Output = {
        type: "text",
        text:
          typeof value === "string"
            ? value
            : inspect(value, { depth: 8, maxArrayLength: 200 }),
      };
      const previous =
        itemId === undefined ? undefined : namedOutput.get(itemId);
      if (previous !== undefined) output[previous] = item;
      else {
        if (itemId !== undefined) namedOutput.set(itemId, output.length);
        emit(item);
      }
    },
    emitImage(
      input:
        | Uint8Array
        | ArrayBuffer
        | string
        | { bytes: Uint8Array | ArrayBuffer; mimeType?: string }
        | PromiseLike<unknown>,
    ) {
      return service.track(async () => {
        const value = (await input) as
          | Uint8Array
          | ArrayBuffer
          | string
          | { bytes: Uint8Array | ArrayBuffer; mimeType?: string };
        let bytes: Uint8Array;
        if (typeof value === "string") {
          if (value.startsWith("file:"))
            bytes = await readFile(fileURLToPath(value));
          else {
            const match = value.match(
              /^data:image\/[a-z+.-]+;base64,([\s\S]+)$/,
            );
            if (!match)
              throw new TypeError(
                "emitImage expects image bytes or a data/file URL",
              );
            bytes = Buffer.from(match[1], "base64");
          }
        } else {
          const source =
            ArrayBuffer.isView(value) || isArrayBuffer(value)
              ? value
              : value?.bytes;
          if (ArrayBuffer.isView(source))
            bytes = new Uint8Array(
              source.buffer,
              source.byteOffset,
              source.byteLength,
            );
          else if (isArrayBuffer(source)) bytes = new Uint8Array(source);
          else
            throw new TypeError(
              "emitImage expects bytes, an ArrayBuffer, or { bytes }",
            );
        }
        if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1024 * 1024)
          throw new TypeError("Image must contain 1 byte to 16 MiB");
        const data = Buffer.from(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        // The bytes decide the type (a declared or URL type cannot relabel other content), and
        // the structure must be a complete image, not just a recognised signature.
        const { mimeType } = validateImage(data);
        emit({ type: "image", data: data.toString("base64"), mimeType });
      });
    },
  };
  Object.freeze(runtime.context.nodeRepl);
  const sink = new Writable({
    write(chunk, _encoding, done) {
      emit({ type: "text", text: String(chunk).replace(/\n$/, "") });
      done();
    },
  });
  runtime.context.console = new Console({ stdout: sink, stderr: sink });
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
    if (message.type === "service_result") {
      service.receive(message as unknown as ServiceReply);
      return;
    }
    if (message.type === "service_callback") {
      const event = message as unknown as CallbackCall;
      void evaluation.run(event.execId, () => service.callback(event));
      return;
    }
    if (message.type === "service_output") {
      const event = message as unknown as { execId: number; item: Output };
      if (event.execId === active?.id) emit(event.item);
      return;
    }
    if (message.type !== "eval" || typeof message.code !== "string") return;
    const code = hoistDeclarations(message.code);
    output = [];
    namedOutput.clear();
    if (needsDocumentation) {
      emit({ type: "text", text: documentation });
      needsDocumentation = false;
    }
    const id = message.id;
    let finishing = false;
    const finish = (error: Error | null, result?: unknown) => {
      if (active?.id !== id || finishing) return;
      finishing = true;
      void (async () => {
        const backgroundError = await service.drain(id);
        if (active?.id !== id) return;
        error ??= backgroundError ?? null;
        if (error) emit({ type: "text", text: describe(error) });
        else if (output.length === 0 && result !== undefined)
          emit({ type: "text", text: inspect(result, { depth: 4 }) });
        const failed = Boolean(error) || (active?.backgroundErrors ?? 0) > 0;
        const guide = (item: Output) =>
          item.type === "text" && item.text === documentation;
        // A failed cell leaves out the app states it emitted (an 11 KB tree before a one-line
        // error, smoke-2 95575366) and names the actions it already sent, so they are not
        // replayed; a successful cell drops those action lines.
        const kind = (item: Output) =>
          item.type === "text" ? item.kind : undefined;
        const sent = output.filter((item) => kind(item) === "action");
        const states = output.filter((item) => kind(item) === "state").length;
        output = output.filter(
          (item) =>
            kind(item) !== "action" && (!failed || kind(item) !== "state"),
        );
        if (failed && states > 0)
          output.unshift({
            type: "text",
            text: `[${states === 1 ? "The app state" : `${states} app states`} this cell read ${states === 1 ? "is" : "are"} left out of the failed result; read it again with app.getAXState() or macos_observe.]`,
          });
        if (failed && sent.length > 0)
          output.push({
            type: "text",
            text: `Before the error this cell sent: ${sent.map((item) => (item as { text: string }).text).join("; ")}. They ran: observe before deciding what to do, and never replay them.`,
          });
        if (failed && output.some(guide)) {
          output = output.filter((item) => !guide(item));
          output.push({ type: "text", text: withheldNote });
          owedDocumentation = true;
        } else if (
          !failed &&
          owedDocumentation &&
          /\bcua\s*\.\s*(getApp|getState|initialize)\s*\(/.test(
            message.code ?? "",
          )
        ) {
          if (!output.some(guide))
            output.unshift({ type: "text", text: documentation });
          owedDocumentation = false;
        }
        active = undefined;
        process.send?.({
          type: "result",
          id,
          isError: failed,
          content: capText(output, guide).map((item) =>
            item.type === "text" ? { type: "text", text: item.text } : item,
          ),
        });
      })();
    };
    active = { id, finish, backgroundErrors: 0 };
    evaluation.run(id, () =>
      runtime.eval(`${code}\n`, runtime.context, "cua_repl", finish),
    );
  },
);
process.on("disconnect", () => {
  runtime.close();
  process.exit(0);
});
