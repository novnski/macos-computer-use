// End-to-end financial guard: real SDK + real signed Rust MCP, local HTTP fixture only.
// Failure inventory: SDK retries a lost response; episode retry spends again; a pending durable
// reservation becomes zero on resume; a new family starts while current spending is unresolved.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { execute } from "../eval/lib/episodes.js";
import { AnthropicModel } from "../eval/lib/models.js";
import { benchmarkBuild } from "../eval/lib/product.js";
import { LocalProvider } from "../eval/lib/vm.js";
import { stageTestWorker } from "./test-worker.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
if (process.argv[2] === "child") {
  const directory = process.argv[3];
  assert.ok(directory.startsWith(`${root}/artifacts/`));
  const provider = new LocalProvider(
    root,
    process.env.MACOS_COMPUTER_USE_APP_PATH as string,
  );
  await execute({
    hostBuild: async () => benchmarkBuild(root),
    directory,
    title: "Local SDK spend failure fixture",
    provider,
    model: new AnthropicModel({ model: "claude-sonnet-5-5", effort: "low" }),
    tasks: [
      {
        id: "durable-spend",
        instruction: "Write the fixture marker with the js tool, then finish",
        graders: [],
        delays: {},
      },
    ],
    limits: {
      maxSteps: 4,
      maxToolCalls: 4,
      wallMs: 30000,
      maxEpisodeUsd: 2,
      maxTokens: 64,
      delayScale: 0,
    },
    maxUsd: 2,
  });
} else {
  const directory = resolve(root, `artifacts/eval-spend-${Date.now()}`);
  await mkdir(directory, { recursive: true });
  const app = await stageTestWorker(root);
  const connections = new Set<Socket>();
  let calls = 0;
  let countRequests = 0;
  const server = createServer((connection) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
    connection.on("error", () => {});
    let buffer = Buffer.alloc(0);
    connection.on("data", (chunk) => {
      buffer = Buffer.concat([
        buffer,
        typeof chunk === "string" ? Buffer.from(chunk) : chunk,
      ]);
      const boundary = buffer.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      const length = Number(
        /content-length:\s*(\d+)/i.exec(
          buffer.subarray(0, boundary).toString(),
        )?.[1],
      );
      if (
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > 4 * 1024 * 1024
      ) {
        connection.destroy();
        return;
      }
      if (buffer.length < boundary + 4 + length) return;
      const request = JSON.parse(
        buffer.subarray(boundary + 4, boundary + 4 + length).toString(),
      );
      const path = buffer
        .subarray(0, boundary)
        .toString()
        .split(" ")[1]
        .split("?")[0];
      if (path === "/v1/messages/count_tokens") {
        countRequests++;
        const body = JSON.stringify({ input_tokens: 60000 });
        connection.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        return;
      }
      assert.equal(request.fallbacks, undefined);
      assert.equal(request.cache_control.ttl, "5m");
      calls++;
      if (calls > 1) {
        connection.destroy();
        return;
      }
      const body = JSON.stringify({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [
          {
            type: "tool_use",
            id: "toolu_fixture",
            name: "js",
            input: { code: "nodeRepl.write('cost-ledger-fixture')" },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });
      connection.end(
        `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const runDirectory = resolve(directory, "run");
  const env = {
    ...getDefaultEnvironment(),
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[0].startsWith("MACOS_COMPUTER_USE_") && entry[1] !== undefined,
      ),
    ),
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_TOOL_PROFILE: "core",
    ANTHROPIC_API_KEY: "fixture-not-a-real-key",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
  };
  const runs: unknown[] = [];
  let outcome = "failed";
  try {
    for (let index = 0; index < 2; index++) {
      const child = Bun.spawn(
        [process.execPath, import.meta.path, "child", runDirectory],
        { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 45000 },
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      await writeFile(resolve(directory, `run-${index}.log`), stdout + stderr);
      runs.push({ exit, calls });
      if (index === 0) {
        const receipt = JSON.parse(
          await readFile(resolve(runDirectory, "run-result.json"), "utf8"),
        );
        assert.equal(receipt.spendComplete, false);
        assert.equal(receipt.spentUsd, null);
        assert(receipt.knownSpentUsd > 0);
        assert(receipt.reservedUsd > 0);
        assert.equal(
          calls,
          2,
          "SDK/episode must not retry the lost billable response",
        );
      } else {
        assert.notEqual(
          exit,
          0,
          "resume must fail before dispatching another model request",
        );
        assert.equal(calls, 2, "resume dispatched another model request");
      }
    }
    outcome = "passed";
  } finally {
    for (const connection of connections) connection.destroy();
    await new Promise<void>((yes) => server.close(() => yes()));
    const artifact = resolve(directory, "result.json");
    await writeFile(
      artifact,
      JSON.stringify(
        {
          outcome,
          paidCalls: 0,
          fixtureHttpRequests: calls,
          noCostCountRequests: countRequests,
          runs,
          artifact,
        },
        null,
        2,
      ),
    );
    console.log(JSON.stringify({ outcome, artifact }));
  }
}
