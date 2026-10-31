import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario8(suiteContext: {
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  outputOf: typeof import("./structured-actions.js").outputOf;
  check: typeof import("./structured-actions.js").check;
  directory: typeof import("./structured-actions.js").directory;
}) {
  const { b, outputOf, check, directory } = suiteContext;

  const big = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Big",
    maxOutputBytes: 4096,
  });
  const bigOutput = outputOf(big);
  const expected = createHash("sha256")
    .update("a".repeat(3000000))
    .digest("hex");
  check(
    "large text output is cut at maxOutputBytes with its full size and hash",
    bigOutput?.truncated === true &&
      String(bigOutput.text).length === 4096 &&
      bigOutput.bytes === 3000000 &&
      bigOutput.sha256 === expected,
    { ...bigOutput, text: String(bigOutput?.text ?? "").length },
  );
  const binary = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Binary",
  });
  check(
    "binary output is reported, not inlined",
    outputOf(binary)?.kind === "binary" &&
      outputOf(binary)?.text === undefined &&
      Boolean(outputOf(binary)?.hint),
    outputOf(binary),
  );
  const target = resolve(directory, "binary-output.bin");
  const saved = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Binary",
    outputPath: target,
  });
  const savedOutput = outputOf(saved);
  const bytes = existsSync(target) ? readFileSync(target) : Buffer.alloc(0);
  check(
    "outputPath keeps the exact bytes",
    savedOutput?.savedTo === target &&
      bytes.length === 12 &&
      createHash("sha256").update(bytes).digest("hex") === savedOutput.sha256,
    savedOutput,
  );
  const exists = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Binary",
    outputPath: target,
  });
  check(
    "an existing outputPath is refused",
    exists.error?.code === "invalid_input",
    exists.error,
  );
}
