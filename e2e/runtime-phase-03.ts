import assert from "node:assert/strict";
import { resolve } from "node:path";
import { buildFixture, startFixture } from "./native-fixture.js";

export async function phase3(suiteContext: {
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
  client: typeof import("./runtime.js").client;
  results: typeof import("./runtime.js").results;
  root: typeof import("./runtime.js").root;
  directory: typeof import("./runtime.js").directory;
  outcome: typeof import("./runtime.js").outcome;
}) {
  const { run, client, results, root, directory } = suiteContext;

  // Round 2's "await is only valid in async functions" (554ef923, ddba99e4): a cell with await
  // and a return, also inside blocks, loops and callbacks.
  for (const [code, expected] of [
    [
      "let w = await Promise.resolve({ n: 4 }); return await w.observe?.() ?? w.n + 1;",
      "5",
    ],
    [
      "for (const n of [1, 2, 3]) { const x = await Promise.resolve(n); if (x === 2) return x * 10 }",
      "20",
    ],
    [
      "const all = await Promise.all([1, 2].map(async (n) => (await Promise.resolve(n)) + 1)); return all.join()",
      "'2,3'",
    ],
    ["if (true) { await Promise.resolve(); }\nreturn 6", "6"],
  ] as const) {
    const cell = await run(code);
    assert.notEqual(cell.result.isError, true, `${code}: ${cell.text}`);
    assert.equal(cell.text, expected, code);
  }
  // A cell's text is capped (section 2e): 1 MB written comes back as 24 KB and a note.
  const flood = await run('nodeRepl.write("x".repeat(1_000_000))');
  assert.ok(
    Buffer.byteLength(flood.text) < 26 * 1024,
    `${Buffer.byteLength(flood.text)} bytes`,
  );
  assert.match(
    flood.text,
    /\[output truncated: 1,000,000 bytes of text, the first 24,576 shown/,
  );
  assert.doesNotMatch(flood.text, /image or binary data/);
  // Bytes listed as numbers (5d72e772 wrote a screenshot's keys) name getPixel.
  const listed = await run(
    "nodeRepl.write(Array.from(new Uint8Array(200_000), (_, i) => i % 256).join())",
  );
  assert.match(listed.text, /image or binary data.*app\.getPixel/);
  const small = await run("nodeRepl.write('y'.repeat(20_000))");
  assert.equal(small.text.length, 20_000, "under the cap, nothing changes");
  const untouched = await run(
    'const quoted = "let x = 1; const y"; { let inner = 1; } nodeRepl.write(quoted + "|" + typeof inner)',
  );
  assert.ok(
    untouched.text.includes("let x = 1; const y|undefined"),
    untouched.text,
  );
  // Section 2c: a failed first entry point carries the error and a pointer, not the API guide;
  // the guide comes with the next cell that succeeds. Errors are not prefixed twice.
  await client.callTool({ name: "js_reset", arguments: {} });
  const failedEntry = await run(
    'var missing = await cua.getApp("No Such App 4f1c9e");',
  );
  results.push({ failedEntryBytes: failedEntry.text.length });
  assert.equal(failedEntry.result.isError, true);
  assert.ok(
    !failedEntry.text.includes("Computer Use: persistent JavaScript"),
    "the guide is withheld from a failed cell",
  );
  assert.ok(failedEntry.text.includes("withheld"), failedEntry.text);
  assert.ok(!failedEntry.text.includes("Error: Error:"), failedEntry.text);
  assert.ok(failedEntry.text.length < 1500, failedEntry.text.slice(0, 300));
  const plainCell = await run('nodeRepl.write("after-failure")');
  assert.equal(
    plainCell.text,
    "after-failure",
    "a cell without an entry point keeps its own output",
  );
  const owed = await run(
    'await cua.getState({emit:false}); nodeRepl.write("entry-point")',
  );
  assert.ok(
    owed.text.includes("Computer Use: persistent JavaScript") &&
      owed.text.includes("entry-point"),
    "the next successful entry point carries the guide",
  );
  // js element indices are macos_observe's elementIds, also as strings; a cell that fails after
  // it acted names the action and leaves the app tree out (smoke-2 95575366).
  const fixture = await startFixture(
    await buildFixture(root),
    resolve(directory, "fixture"),
  );
  try {
    const app = String(fixture.pid);
    const observed = await client.callTool({
      name: "macos_observe",
      arguments: { app },
    });
    const slider = (
      observed.structuredContent as {
        data: { elements: { elementId: string; role: string }[] };
      }
    ).data.elements.find((item) => item.role === "AXSlider");
    assert.ok(slider, "fixture slider observed");
    const byString = await run(
      `let app = await cua.getApp("${app}"); await app.setValue("${slider.elementId}", 60); nodeRepl.write("set-by-string")`,
    );
    assert.ok(
      !byString.result.isError && byString.text.includes("set-by-string"),
      byString.text.slice(0, 400),
    );
    assert.ok(
      await fixture.until((state) => Math.round(Number(state.slider)) === 60),
      "a macos_observe elementId as a string sets the slider",
    );
    const afterAction = await run(
      `let app = await cua.getApp("${app}"); await app.setValue(${slider.elementId}, 30); throw new Error("after-action-marker")`,
    );
    assert.ok(afterAction.result.isError, "the cell failed");
    assert.ok(
      afterAction.text.includes(
        `Before the error this cell sent: set value on [${slider.elementId}]`,
      ),
      afterAction.text.slice(0, 600),
    );
    assert.ok(
      !afterAction.text.includes("AXApplication"),
      "the failed result leaves the app tree out",
    );
    assert.ok(
      await fixture.until((state) => Math.round(Number(state.slider)) === 30),
      "the action before the error ran",
    );
    const badIndex = await run(
      `let app = await cua.getApp("${app}"); await app.setValue("slider", 10)`,
    );
    assert.ok(
      badIndex.result.isError &&
        badIndex.text.includes("macos_observe or macos_find elementId") &&
        !badIndex.text.includes("Before the error this cell sent"),
      badIndex.text.slice(0, 600),
    );
    await Bun.sleep(300);
    assert.equal(Math.round(Number((await fixture.state()).slider)), 30);
  } finally {
    fixture.app.kill();
  }
  suiteContext.outcome = "passed";
}
