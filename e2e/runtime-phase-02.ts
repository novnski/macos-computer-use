// Ordered runtime scenario phase 2; the entry owns cleanup and artifacts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";

export async function phase2(suiteContext: {
  rejected: [string, string][];
  run: (
    code: string,
    timeout_ms?: number,
  ) => Promise<{
    result: {
      [x: string]: unknown;
      content: (
        | {
            type: "text";
            text: string;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
        | {
            type: "image";
            data: string;
            mimeType: string;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
        | {
            type: "audio";
            data: string;
            mimeType: string;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
        | {
            uri: string;
            name: string;
            type: "resource_link";
            description?: string | undefined;
            mimeType?: string | undefined;
            size?: number | undefined;
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
            icons?:
              | {
                  src: string;
                  mimeType?: string | undefined;
                  sizes?: string[] | undefined;
                  theme?: "light" | "dark" | undefined;
                }[]
              | undefined;
            title?: string | undefined;
          }
        | {
            type: "resource";
            resource:
              | {
                  uri: string;
                  text: string;
                  mimeType?: string | undefined;
                  _meta?: { [x: string]: unknown } | undefined;
                }
              | {
                  uri: string;
                  blob: string;
                  mimeType?: string | undefined;
                  _meta?: { [x: string]: unknown } | undefined;
                };
            annotations?:
              | {
                  audience?: ("user" | "assistant")[] | undefined;
                  priority?: number | undefined;
                  lastModified?: string | undefined;
                }
              | undefined;
            _meta?: { [x: string]: unknown } | undefined;
          }
      )[];
      _meta?:
        | {
            [x: string]: unknown;
            "io.modelcontextprotocol/serverInfo"?:
              | {
                  version: string;
                  name: string;
                  websiteUrl?: string | undefined;
                  description?: string | undefined;
                  icons?:
                    | {
                        src: string;
                        mimeType?: string | undefined;
                        sizes?: string[] | undefined;
                        theme?: "light" | "dark" | undefined;
                      }[]
                    | undefined;
                  title?: string | undefined;
                }
              | undefined;
          }
        | undefined;
      structuredContent?: unknown;
      isError?: boolean | undefined;
    };
    text: string;
  }>;
  png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSX79HwAEkwJyez9mOgAAAABJRU5ErkJggg==";
  gif1: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=";
  root: typeof import("./runtime.js").root;
  jpeg: string;
  env: typeof import("./runtime.js").env;
  results: typeof import("./runtime.js").results;
  client: typeof import("./runtime.js").client;
}) {
  const { rejected, run, png, gif1, root, jpeg, env, results, client } =
    suiteContext;

  for (const [name, bytes] of rejected) {
    const result = await run(`await nodeRepl.emitImage(${bytes})`);
    assert.ok(
      result.result.isError &&
        !result.result.content.some((item) => item.type === "image"),
      `malformed image rejected: ${name}`,
    );
  }
  const accepted = [
    `Buffer.from('${png}','base64')`,
    `Buffer.from('${gif1}','base64')`,
    `require("fs").readFileSync(${JSON.stringify(resolve(root, "dist/extension/icon128.png"))})`,
    // A 2x2 lossy WebP and a JPEG written by macOS's own encoder.
    "Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8Por/zNExzH7V//lKvBY3N8AAA==','base64')",
    `require("fs").readFileSync(${JSON.stringify(jpeg)})`,
  ];
  for (const bytes of accepted) {
    const result = await run(`await nodeRepl.emitImage(${bytes})`);
    assert.ok(
      !result.result.isError &&
        result.result.content.some((item) => item.type === "image"),
      "complete image accepted",
    );
  }
  assert.ok(
    (await run("nodeRepl.write(process.execPath)")).text.length > 0,
    "runtime answers after the checks",
  );
  // A 67-byte PNG declaring 1x150,000,000 pixels needs 300 MB decoded: refused from its header
  // arithmetic, without allocating per row, in a runtime whose heap is capped at 64 MiB.
  const capped = new Client({ name: "runtime-e2e-capped", version: "1" });
  await capped.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", env),
      stderr: "pipe",
    }),
  );
  try {
    const cappedRun = async (code: string) => {
      const result = await capped.callTool({ name: "js", arguments: { code } });
      const text = result.content
        .filter((item) => item.type === "text")
        .map((item) => (item as { text: string }).text)
        .join("\n");
      results.push({ capped: code.slice(0, 80), text: text.slice(0, 200) });
      return { result, text };
    };
    await cappedRun('var sentinel = "kept"');
    const started = Date.now();
    const oversized = await cappedRun(
      "await nodeRepl.emitImage(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEI8NGAAQAAAACrhYD6AAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==','base64'))",
    );
    assert.ok(
      oversized.result.isError && oversized.text.includes("too large"),
      "oversized PNG is rejected by its declared size",
    );
    assert.ok(Date.now() - started < 1000, "rejection is immediate");
    assert.ok(
      (await cappedRun("nodeRepl.write(typeof sentinel)")).text.includes(
        "string",
      ),
      "the runtime survives (its state is kept)",
    );
  } finally {
    await capped.close();
  }
  // Execution lifecycle across the separated service: issued output must settle on both paths.
  const outputDrain = await run(
    `nodeRepl.emitImage(Promise.resolve(Buffer.from('${png}','base64'))); nodeRepl.write('issued image')`,
  );
  assert.ok(outputDrain.result.content.some((item) => item.type === "image"));
  const errorDrain = await run(
    `nodeRepl.emitImage(Promise.resolve(Buffer.from('${png}','base64'))); throw new Error('after-issued-image')`,
  );
  assert.ok(
    errorDrain.result.isError &&
      errorDrain.result.content.some((item) => item.type === "image"),
  );
  const ignoredImageError = await run(
    "nodeRepl.emitImage(Promise.resolve(Buffer.from('not an image'))); void 0",
  );
  assert.equal(ignoredImageError.result.isError, true);
  const named = await run(
    "nodeRepl.write('old named output','one'); nodeRepl.write('new named output','one'); nodeRepl.write(nodeRepl.cwd); nodeRepl.write(Object.isFrozen(nodeRepl))",
  );
  assert.ok(
    named.text.includes("new named output") &&
      !named.text.includes("old named output"),
  );
  assert.ok(named.text.includes("true"));
  const identities = await run(
    "nodeRepl.write(JSON.stringify({kernel:process.pid,supervisor:process.ppid}))",
  );
  const identity = JSON.parse(
    identities.text.split("\n").find((line) => line.startsWith('{"kernel":')) ??
      "null",
  ) as { kernel: number; supervisor: number };
  assert.ok(identity);
  const children = execFileSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (row): row is RegExpMatchArray =>
        Boolean(row) && Number(row?.[2]) === identity.supervisor,
    )
    .map((row) => ({ pid: Number(row[1]), command: row[3] }));
  const evaluator = children.find(
    (child) =>
      child.pid === identity.kernel && child.command.includes("repl-worker.js"),
  );
  const service = children.find((child) =>
    child.command.includes("service-worker.js"),
  );
  assert.ok(
    evaluator && service && evaluator.pid !== service.pid,
    "evaluator and computer-use service are separate supervised processes",
  );
  await client.callTool({ name: "js_reset", arguments: {} });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 20 && (alive(evaluator.pid) || alive(service.pid)); i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(
    !alive(evaluator.pid) && !alive(service.pid),
    "reset terminates both old child processes",
  );
  const fresh = await run(
    "nodeRepl.write(JSON.stringify({kernel:process.pid,supervisor:process.ppid}))",
  );
  const freshIdentity = JSON.parse(
    fresh.text.split("\n").find((line) => line.startsWith('{"kernel":')) ??
      "null",
  ) as { kernel: number; supervisor: number };
  assert.notEqual(freshIdentity.kernel, identity.kernel);
  results.push({
    serviceBoundary: {
      evaluator,
      service,
      supervisor: identity.supervisor,
      oldChildrenGone: true,
      freshIdentity,
    },
  });
  // docs/features/tool-loop.md, section 2b: top-level let, const and class declared again in a
  // later cell; strings and nested blocks are left alone; a class followed by "(" is not called.
  const declared = await run(
    'let redeclared = 1; const fixed = "a"; class Shape { size() { return 1; } }',
  );
  assert.notEqual(declared.result.isError, true, declared.text);
  const again = await run(
    'let redeclared = 2; const fixed = "b"; class Shape { size() { return 2; } }\n(nodeRepl.write(JSON.stringify([redeclared, fixed, new Shape().size()])))',
  );
  assert.ok(again.text.includes('[2,"b",2]'), again.text);
  // A return outside any function ends the cell with its value, and declarations still repeat
  // in later cells of the same session (round 2: "Illegal return statement").
  const returned = await run("return 1");
  assert.equal(
    returned.text,
    "1",
    "a top-level return gives the cell its value",
  );
  assert.notEqual(returned.result.isError, true, returned.text);
  const early = await run(
    "const r = 1; if (r === 1) { return 'first ' + r }\nreturn 'second'",
  );
  assert.equal(early.text, "'first 1'", early.text);
  const redeclared2 = await run("const r = 2; nodeRepl.write(String(r))");
  assert.equal(redeclared2.text, "2", redeclared2.text);
}
