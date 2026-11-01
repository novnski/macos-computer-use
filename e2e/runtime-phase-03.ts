import assert from "node:assert/strict";
import { resolve } from "node:path";
import { buildFixture, startFixture } from "./native-fixture.js";
import { verifyRuntimeSliderSafety } from "./runtime-slider-fixture.js";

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
  env: typeof import("./runtime.js").env;
  outcome: typeof import("./runtime.js").outcome;
}) {
  const { run, client, results, root, directory, env } = suiteContext;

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
      "2,3",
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
  // Failure inventory: the binary hint disappears for truncated decimal or mixed-case base64;
  // ordinary text is mislabeled; only the first output item is sampled; stale replaced named
  // output leaves a spurious truncation/hint; hint bytes exceed the shared output ceiling.
  const encoded = await run("nodeRepl.write('Ab0/'.repeat(10000))");
  assert.match(encoded.text, /image or binary data.*app\.getPixel/);
  const lateEncoded = await run(
    "nodeRepl.write('x'.repeat(26000)); nodeRepl.write('1,'.repeat(1500))",
  );
  assert.match(lateEncoded.text, /image or binary data.*app\.getPixel/);
  const replaced = await run(
    "nodeRepl.write('1,'.repeat(20000),'replace'); nodeRepl.write('small','replace')",
  );
  assert.equal(
    replaced.text,
    "small",
    "only the final named output is counted",
  );
  const replacedLarge = await run(
    "nodeRepl.write('1,'.repeat(20000),'replace'); nodeRepl.write('x'.repeat(30000),'replace')",
  );
  assert.match(replacedLarge.text, /output truncated/);
  assert.doesNotMatch(replacedLarge.text, /image or binary data/);
  for (const output of [
    listed.result,
    encoded.result,
    lateEncoded.result,
    replaced.result,
    replacedLarge.result,
  ]) {
    assert.notEqual(
      output.isError,
      true,
      "binary-output scenarios complete successfully",
    );
    const size = output.content.reduce(
      (total, item) =>
        total + (item.type === "text" ? Buffer.byteLength(item.text) : 0),
      0,
    );
    assert.ok(
      size <= 24 * 1024,
      `text and guidance share the real ${size}-byte cap`,
    );
  }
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
  // The public Rust API exposes stable string element IDs and snapshot-local numeric indices.
  // Both must address the fixture; failed cells must report delivery and withhold the tree.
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
    const observation = (
      observed.structuredContent as {
        data: {
          observationId: string;
          elements: { elementId: string; role: string; secure: boolean }[];
        };
      }
    ).data;
    const slider = observation.elements.find(
      (item) => item.role === "AXSlider",
    );
    assert.ok(slider, "fixture slider observed");
    // Failure-first: malformed/non-finite/out-of-range values and secure fields must not
    // dispatch or consume this observation. Verify both fixture state and a later valid call.
    const beforeInvalid = await fixture.state();
    for (const invalidText of ["loud", "NaN", "Infinity", "-1", "101"]) {
      const refused = await client.callTool({
        name: "macos_set_value",
        arguments: {
          observationId: observation.observationId,
          elementId: slider.elementId,
          text: invalidText,
        },
      });
      const body = refused.structuredContent as {
        ok?: boolean;
        error?: {
          code?: string;
          message?: string;
          details?: { replay?: boolean };
        };
      };
      results.push({ sliderInvalid: invalidText, result: refused });
      assert.equal(body.ok, false, invalidText);
      assert.equal(body.error?.code, "invalid_input", invalidText);
      assert.match(body.error?.message ?? "", /nothing was sent/i);
      assert.equal(body.error?.details?.replay, false);
      assert.equal(
        Number((await fixture.state()).slider),
        Number(beforeInvalid.slider),
      );
    }
    const secure = observation.elements.find((item) => item.secure);
    assert.ok(secure, "fixture secure field observed");
    const secureRefusal = await client.callTool({
      name: "macos_set_value",
      arguments: {
        observationId: observation.observationId,
        elementId: secure.elementId,
        text: "runtime-secure-canary",
      },
    });
    const secureBody = secureRefusal.structuredContent as {
      ok?: boolean;
      error?: { code?: string; details?: { replay?: boolean } };
    };
    results.push({ sliderSecureRefusal: secureRefusal });
    assert.equal(secureBody.ok, false);
    assert.equal(secureBody.error?.code, "secure_field");
    assert.equal(secureBody.error?.details?.replay, false);
    assert.equal(
      Number((await fixture.state()).secureLength),
      Number(beforeInvalid.secureLength),
    );
    const directSlider = await client.callTool({
      name: "macos_set_value",
      arguments: {
        observationId: observation.observationId,
        elementId: slider.elementId,
        text: "30",
      },
    });
    const directBody = directSlider.structuredContent as {
      ok?: boolean;
      data?: {
        slider?: {
          route?: string;
          requested?: number;
          value?: number;
          steps?: number;
        };
      };
    };
    results.push({ sliderSameObservation: directSlider });
    assert.equal(
      directBody.ok,
      true,
      "pre-dispatch refusals preserve the same observation",
    );
    assert.equal(directBody.data?.slider?.route, "value");
    assert.equal(directBody.data?.slider?.requested, 30);
    assert.equal(directBody.data?.slider?.value, 30);
    assert.ok(
      await fixture.until((state) => Math.round(Number(state.slider)) === 30),
      "direct numeric assignment changed the independently read fixture",
    );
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
      `let app = await cua.getApp("${app}"); var runtimeSliderState = await app.getAXState({emit:false,disableDiffing:true}); var runtimeSliderMatch = runtimeSliderState.match(/\\[(\\d+)\\] @\\S+ AXSlider(?:\\s|$)/m); if(!runtimeSliderMatch) throw new Error("fixture slider not observed"); await app.setValue(Number(runtimeSliderMatch[1]), 30); throw new Error("after-action-marker")`,
    );
    assert.ok(afterAction.result.isError, "the cell failed");
    assert.match(afterAction.text, /after-action-marker/);
    assert.match(
      afterAction.text,
      /Native actions attempted before this cell failed:.*set_value: delivered_unverified/,
    );
    assert.match(afterAction.text, /observe before deciding.*do not replay/i);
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
        badIndex.text.includes("this operation requires an observed element") &&
        !badIndex.text.includes(
          "Native actions attempted before this cell failed",
        ),
      badIndex.text.slice(0, 600),
    );
    await Bun.sleep(300);
    assert.equal(Math.round(Number((await fixture.state()).slider)), 30);
  } finally {
    fixture.app.kill();
  }
  await verifyRuntimeSliderSafety({ client, root, directory, results, env });
  suiteContext.outcome = "passed";
}
