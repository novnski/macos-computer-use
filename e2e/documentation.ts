// Failure-first C1 oracle: missing safety/method discovery; help launches/prompts; string
// spoofing; failed-cell state/guide leaks; reset/turn-end/session coupling; silent repeated
// help suppression; mixed-generation/looping recovery; oversized or half-rule output;
// delivery diagnostics hidden by text pressure; probe/legacy routing counted as production.
// Expectations below are independent of the Rust documentation registry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  permissionSemantics,
  verifyNativeErrorMetadata,
} from "./documentation-support.js";
import { buildFixture, startFixture } from "./native-fixture.js";
import { gatewayDir, socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM only");
assert.notEqual(
  process.env.MACOS_COMPUTER_USE_E2E_RUNTIME,
  "legacy-baseline",
  "Rust production only",
);
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/documentation-${Date.now()}`);
await mkdir(directory, { recursive: true, mode: 0o700 });
const topics = [
  "bootstrap",
  "native",
  "images",
  "browser",
  "browser-playwright",
  "browser-services",
  "waits",
  "system",
  "workflows",
  "scripts",
  "runtime",
];
const transcript: unknown[] = [];
const clients: Client[] = [];
const stderr: string[] = [];
const bytes: Record<string, number> = {};
let outcome = "failed";
let failure: string | undefined;
let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
let workflow: string | undefined;
let direct: Client | undefined;
let gateway: Client | undefined;
const sessions: string[] = [];
type Reply = Awaited<ReturnType<Client["callTool"]>>;
const texts = (result: Reply) =>
  result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
const text = (result: Reply) => texts(result).join("\n");
const guiProcesses = () =>
  execFileSync("/bin/ps", ["-axo", "pid=,comm="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(".app/Contents/MacOS/"));
let env: Record<string, string> | undefined;
async function connect(
  kind: "mcp" | "gateway",
  profile: "core" | "full" = "core",
) {
  assert(env, "production environment prepared");
  const client = new Client({ name: `documentation-${kind}`, version: "1" });
  clients.push(client);
  const transport = new StdioClientTransport({
    ...productLaunch(root, kind, {
      ...env,
      MACOS_COMPUTER_USE_TOOL_PROFILE: profile,
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
  await client.connect(transport);
  return client;
}
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 30000 },
  );
  const count = texts(result).reduce(
    (sum, value) => sum + Buffer.byteLength(value),
    0,
  );
  transcript.push({ name, args, result, textBytes: count });
  assert(count <= 24576, `final text ceiling: ${count}`);
  return result;
}
async function cell(
  client: Client,
  code: string,
  session?: string,
  error?: RegExp,
) {
  const result = await call(client, "js", {
    code,
    ...(session ? { session_id: session } : {}),
  });
  assert.equal(result.isError === true, !!error, text(result));
  if (error) assert.match(text(result), error);
  return result;
}
const bootstrap = (result: Reply) =>
  texts(result).filter((value) =>
    value.startsWith("Computer Use: persistent JavaScript"),
  );
const topicBody = (result: Reply, id: string) => {
  const bodies =
    id === "bootstrap"
      ? bootstrap(result)
      : texts(result).filter((value) => value.startsWith(`## ${id}\n`));
  assert.equal(bodies.length, 1, `one complete ${id} block: ${text(result)}`);
  return bodies[0] as string;
};
try {
  env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
    MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    MACOS_COMPUTER_USE_TOOL_PROFILE: "core",
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir("documentation"),
    MACOS_COMPUTER_USE_GATEWAY_RUNTIME: "rust",
  };
  direct = await connect("mcp");
  const second = await connect("mcp");
  // Permission tools are intentionally absent from core. Observe through an explicit full
  // client; keep the main test/default profile core and register all PIDs before baseline.
  const permissionObserver = await connect("mcp", "full");
  const pressure = await connect("mcp");
  assert(
    !(await direct.listTools()).tools.some(
      (tool) => tool.name === "macos_permissions",
    ),
  );
  const permissionsBefore = await call(permissionObserver, "macos_permissions");
  assert.notEqual(permissionsBefore.isError, true, text(permissionsBefore));
  const appsBefore = guiProcesses();
  const first = await cell(direct, "await cua.help()");
  assert(
    !texts(first).some((value) => value.startsWith("[macOS Computer Use]")),
    "static help is not app content",
  );
  assert.equal(bootstrap(first).length, 1);
  const safety = bootstrap(first)[0] as string;
  assert(
    Buffer.byteLength(safety) < 2905,
    "automatic payload improves on static baseline",
  );
  for (const phrase of [
    "one-use",
    "untrusted",
    "secure",
    "foreground",
    "Stop",
    "reset",
    "turn_ended",
    "never replay",
  ])
    assert(safety.includes(phrase), `mandatory rule: ${phrase}`);
  for (const id of topics)
    assert(text(first).includes(`cua.help("${id}")`), id);
  assert.equal(bootstrap(await cell(second, "await cua.help()")).length, 1);
  const bodies = new Map<string, string>();
  for (const id of topics) {
    const body = topicBody(
      await cell(direct, `await cua.help(${JSON.stringify(id)})`),
      id,
    );
    bodies.set(id, body);
    bytes[id] = Buffer.byteLength(body);
    assert(bytes[id] <= (id === "bootstrap" ? 6000 : 8000), `${id} byte cap`);
  }
  assert.deepEqual(
    guiProcesses(),
    appsBefore,
    "help launches no GUI application or browser",
  );
  const permissionsAfter = await call(permissionObserver, "macos_permissions");
  assert.notEqual(permissionsAfter.isError, true, text(permissionsAfter));
  assert.deepEqual(
    permissionSemantics(permissionsAfter),
    permissionSemantics(permissionsBefore),
    "help changes no permission state",
  );
  // A successful cell that catches admission overflow still receives its first bootstrap
  // after both shaping passes, with a native-read notice and large ordinary output present.
  const pressured = await cell(
    pressure,
    `try {
    for (let index = 0; index < 16; index++) await cua.help("native");
  } catch (error) {
    if (!String(error).includes("documentation_output_limit")) throw error;
  }
  await cua.listApps({emit:false}); nodeRepl.write("é".repeat(40000));`,
  );
  assert.equal(
    bootstrap(pressured).length,
    1,
    "first bootstrap survives successful clipping",
  );
  assert.match(text(pressured), /documentation_output_limit/);
  assert.equal(
    bootstrap(await cell(pressure, "await cua.help()")).length,
    0,
    "a delivered automatic bootstrap is not repeated after successful clipping",
  );
  // Public facade introspection is independent of the registry and performs no UI work.
  await cell(
    direct,
    `for (const name of Object.keys(cua)) {
    if (!${JSON.stringify([...bodies.values()].join("\n"))}.includes(name))
      throw new Error('undocumented public cua member: '+name);
  }`,
  );
  const repeated = await cell(
    direct,
    'await cua.help("native"); await cua.help("native")',
  );
  assert.equal(
    texts(repeated).filter((value) => value === bodies.get("native")).length,
    2,
  );
  await cell(
    direct,
    'await cua.help("missing-topic-c1")',
    undefined,
    /unknown_help_topic/,
  );
  await cell(direct, 'await cua.help("")', undefined, /unknown_help_topic/);
  await cell(direct, "await cua.help(7)", undefined, /invalid_input/);
  await cell(
    direct,
    'await cua.rewriteDocumentation({after:"native",version:"stale"})',
    undefined,
    /invalid_input|stale_documentation/,
  );
  const recovery: string[] = [];
  let cursor: Record<string, unknown> | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < topics.length; page++) {
    const result = await cell(
      direct,
      `await cua.rewriteDocumentation(${cursor ? JSON.stringify(cursor) : ""})`,
    );
    const guide = texts(result).find((value) =>
      value.startsWith("Computer Use full guide"),
    );
    assert(guide, "full guide page");
    assert(Buffer.byteLength(guide) <= 16000, "whole-page bound");
    recovery.push(guide);
    for (const id of topics)
      if (guide.includes(bodies.get(id) as string)) {
        assert(!seen.has(id), `duplicate recovery topic ${id}`);
        seen.add(id);
      }
    const next = /^Continue: await cua\.rewriteDocumentation\((.+)\);$/m.exec(
      guide,
    );
    if (!next) {
      assert.match(guide, /End of full guide\./);
      cursor = undefined;
      break;
    }
    const nextCursor = JSON.parse(next[1] as string) as Record<string, unknown>;
    assert.notDeepEqual(nextCursor, cursor, "cursor advances");
    cursor = nextCursor;
  }
  assert.equal(cursor, undefined, "recovery terminates");
  assert.deepEqual(
    [...seen],
    topics,
    "all independent expected topics recover exactly once",
  );
  const restart = await cell(direct, "await cua.rewriteDocumentation()");
  assert(
    texts(restart).includes(recovery[0] as string),
    "zero-argument recovery restarts",
  );
  await cell(
    direct,
    `var ordinaryGuide = ${JSON.stringify(bodies.get("native"))}; nodeRepl.write(ordinaryGuide.repeat(20))`,
  );
  await cell(
    direct,
    'for(let i=0;i<30;i++) await cua.help("native")',
    undefined,
    /documentation_output_limit/,
  );
  await call(direct, "js_reset");
  const failedInitialization = await cell(
    direct,
    `await cua.getApp(${JSON.stringify(`C1 absent application ${Date.now()}`)})`,
    undefined,
    /./,
  );
  assert.doesNotMatch(text(failedInitialization), /timed out|timeout/i);
  assert.doesNotMatch(
    text(failedInitialization),
    /read.only/i,
    "native refusal must not be masked by a read-only error-code TypeError",
  );
  assert.equal(bootstrap(failedInitialization).length, 0);
  assert.match(text(failedInitialization), /withheld/);
  assert.equal(
    text(
      await cell(
        direct,
        'nodeRepl.write("plain-after-initialization-failure")',
      ),
    ),
    "plain-after-initialization-failure",
  );
  assert.equal(bootstrap(await cell(direct, "await cua.help()")).length, 1);
  await verifyNativeErrorMetadata(direct, cell);
  await call(direct, "js_reset");
  const failed = await cell(
    direct,
    'await cua.help("images"); throw new Error("c1-failed-help")',
    undefined,
    /c1-failed-help/,
  );
  assert.equal(bootstrap(failed).length, 0);
  assert(!texts(failed).some((value) => value.startsWith("## images\n")));
  assert.match(text(failed), /withheld/);
  assert.equal(
    text(await cell(direct, 'nodeRepl.write("plain-after-failure")')),
    "plain-after-failure",
  );
  assert.equal(bootstrap(await cell(direct, "await cua.help()")).length, 1);
  await cell(direct, "var persistedC1 = 73");
  await call(direct, "turn_ended");
  assert.equal(text(await cell(direct, "nodeRepl.write(persistedC1)")), "73");
  assert.equal(bootstrap(await cell(direct, "await cua.help()")).length, 0);
  await call(direct, "js_reset");
  const reset = await cell(direct, "nodeRepl.write(typeof persistedC1)");
  assert.equal(bootstrap(reset).length, 1);
  assert(
    texts(reset).includes("undefined"),
    "reset discards previous bindings",
  );
  assert.equal(bootstrap(await cell(second, "await cua.help()")).length, 0);
  gateway = await connect("gateway");
  for (let index = 0; index < 2; index++) {
    const opened = await call(gateway, "session_open");
    assert.notEqual(opened.isError, true, text(opened));
    const session = (JSON.parse(text(opened)) as { session_id: string })
      .session_id;
    assert.equal(typeof session, "string");
    sessions.push(session);
    assert.equal(
      bootstrap(await cell(gateway, "await cua.help()", session)).length,
      1,
    );
    assert.equal(
      bootstrap(await cell(gateway, "await cua.help()", session)).length,
      0,
    );
    const guide = await cell(
      gateway,
      "await cua.rewriteDocumentation()",
      session,
    );
    assert.equal(
      texts(guide).filter((value) => value === recovery[0]).length,
      1,
      "gateway preserves recovery page once",
    );
  }
  assert.notEqual(sessions[0], sessions[1]);
  await call(gateway, "js_reset", { session_id: sessions[0] });
  assert.equal(
    bootstrap(
      await cell(gateway, 'nodeRepl.write("gateway-reset")', sessions[0]),
    ).length,
    1,
  );
  assert.equal(
    bootstrap(await cell(gateway, "await cua.help()", sessions[1])).length,
    0,
  );
  fixture = await startFixture(
    await buildFixture(root),
    resolve(directory, "fixture"),
  );
  const app = String(fixture.pid);
  const before = await fixture.state();
  await writeFile(
    resolve(directory, "fixture-before.json"),
    JSON.stringify(before, null, 2),
  );
  await call(direct, "js_reset");
  const initialized = await cell(
    direct,
    `var c1app = await cua.getApp(${JSON.stringify(app)});`,
  );
  assert.equal(bootstrap(initialized).length, 1);
  const observed = await cell(
    direct,
    `var namesC1 = Object.keys(c1app); nodeRepl.write(JSON.stringify(namesC1));`,
  );
  for (const name of JSON.parse(text(observed)) as string[])
    assert(
      [...bodies.values()].some((body) => body.includes(name)),
      `app method ${name}`,
    );
  workflow = `c1-doc-${Date.now()}`;
  await cell(
    direct,
    `await cua.workflows.record(${JSON.stringify(workflow)});
    var stateC1 = await c1app.getAXState({emit:false,disableDiffing:true});
    var buttonC1 = /\\[(\\d+)\\].*AXButton.*title="Increment"/.exec(stateC1);
    if(!buttonC1) throw new Error('fixture button not observed');
    await c1app.press(Number(buttonC1[1])); await cua.workflows.stop({save:true});`,
  );
  assert(
    await fixture.until(
      (state) => Number(state.clicks) === Number(before.clicks) + 1,
    ),
  );
  const runOnce = await cell(
    direct,
    `await cua.workflows.run(${JSON.stringify(workflow)});`,
  );
  assert.equal(bootstrap(runOnce).length, 0);
  assert(
    await fixture.until(
      (state) => Number(state.clicks) === Number(before.clicks) + 2,
    ),
  );
  const delivery = await cell(
    direct,
    `var effectStateC1 = await c1app.getAXState({disableDiffing:true});
    await c1app.getScreenshot();
    var effectButtonC1 = /\\[(\\d+)\\].*AXButton.*title="Increment"/.exec(effectStateC1);
    if(!effectButtonC1) throw new Error('fixture button not observed');
    await c1app.press(Number(effectButtonC1[1])); nodeRepl.write('é'.repeat(40000));
    await cua.help('native'); throw new Error('c1-output-pressure')`,
    undefined,
    /c1-output-pressure/,
  );
  assert.match(text(delivery), /withheld|read.*again/);
  assert.match(
    text(delivery),
    /Native actions attempted before this cell failed:/,
  );
  assert(!text(delivery).includes("AXApplication"), "failed state withheld");
  assert(
    await fixture.until(
      (state) => Number(state.clicks) === Number(before.clicks) + 3,
    ),
    "one effect before failed-cell recovery, never replayed",
  );
  const image = delivery.content.find((item) => item.type === "image");
  assert(image?.type === "image", "failed cells retain explicit image output");
  assert.equal(image.mimeType, "image/png");
  const pixels = Buffer.from(image.data, "base64");
  assert.equal(pixels.subarray(0, 4).toString("hex"), "89504e47");
  await writeFile(resolve(directory, "fixture-output.png"), pixels);
  await writeFile(
    resolve(directory, "fixture-final.json"),
    JSON.stringify(await fixture.state(), null, 2),
  );
  outcome = "passed";
} catch (error) {
  failure = String(error);
  throw error;
} finally {
  if (workflow && direct)
    await call(direct, "js", {
      code: `await cua.workflows.remove(${JSON.stringify(workflow)})`,
    }).catch((error) => transcript.push({ cleanup: String(error) }));
  if (gateway)
    for (const session_id of sessions)
      await call(gateway, "session_close", { session_id }).catch(() => {});
  if (direct) await call(direct, "turn_ended").catch(() => {});
  fixture?.app.kill();
  for (const client of clients) await client.close().catch(() => {});
  if (env && gateway) {
    const launch = productLaunch(root, "gateway", env);
    try {
      execFileSync(launch.command, [...launch.args, "--stop"], {
        env: launch.env,
        stdio: "pipe",
        timeout: 10000,
      });
    } catch (error) {
      transcript.push({ gatewayCleanup: String(error) });
      outcome = "failed";
      failure ??= "owned gateway cleanup failed";
      process.exitCode = 1;
    }
  }
  await writeFile(
    resolve(directory, "transcript.jsonl"),
    transcript.map((value) => JSON.stringify(value)).join("\n"),
  );
  await writeFile(
    resolve(directory, "documentation-bytes.json"),
    JSON.stringify({ staticBaseline: 2905, bytes }, null, 2),
  );
  await writeFile(
    resolve(directory, "coverage.json"),
    JSON.stringify(
      {
        expectedTopics: topics,
        expectedSafety: [
          "one-use",
          "untrusted",
          "secure",
          "foreground",
          "Stop",
          "reset",
          "turn_ended",
          "never replay",
        ],
        observedTopicBytes: bytes,
        publicFacadeCoverage:
          "cua and fixture app members checked against recovered text",
      },
      null,
      2,
    ),
  );
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify(
      {
        outcome,
        exitCode: outcome === "passed" ? 0 : 1,
        failure,
        topics,
        stderr,
        requiredCompanionCoverage: [
          "runtime",
          "perception",
          "rust-js",
          "browser",
          "workflows",
        ],
        limitation:
          "No-launch process/permission readback cannot alone rule out transient prompts; inspect the session dispatch trace.",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, directory }));
}
