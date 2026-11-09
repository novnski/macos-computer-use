// End-to-end financial guard: real SDK + real signed Rust MCP, local HTTP fixture only.
// Failure inventory: SDK retries a lost response; episode retry spends again; a pending durable
// reservation becomes zero on resume; a new family starts while current spending is unresolved;
// a second command gets a fresh allowance; a missing ledger reads as $0; a retry escapes the total.
// See docs/features/evaluation-spend-ledger.md. The ledger here is a temporary fixture file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { execute } from "../eval/lib/episodes.js";
import { AnthropicModel } from "../eval/lib/models.js";
import { benchmarkBuild } from "../eval/lib/product.js";
import { benchmarkLedgerPath } from "../eval/lib/spend.js";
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
  const local = new LocalProvider(
    root,
    process.env.MACOS_COMPUTER_USE_APP_PATH as string,
  );
  const provider =
    process.env.MCU_EVAL_SPEND_DISPOSE_FAILURE === "1"
      ? {
          name: local.name,
          preflight: () => local.preflight(),
          start: async (episode: string) => {
            const guest = await local.start(episode);
            return {
              ...guest,
              dispose: async () => {
                await guest.dispose();
                throw new Error("fixture post-episode inventory mismatch");
              },
            };
          },
        }
      : local;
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
    aggregateLedger: benchmarkLedgerPath(),
    excluded: [
      {
        id: "fixture-excluded",
        family: "macarena",
        source: "image-exclusion",
        reason: "Fixture reason for leaving a task out",
      },
    ],
  });
} else {
  const directory = resolve(root, `artifacts/eval-spend-${Date.now()}`);
  await mkdir(directory, { recursive: true });
  const app = await stageTestWorker(root);
  const connections = new Set<Socket>();
  let calls = 0;
  let countRequests = 0;
  // lost: the second model response is dropped. retry: every second token count fails, which
  // ends the attempt as infrastructure with its spending settled, so the episode is retried.
  let fixtureMode: "lost" | "retry" | "done" = "lost";
  let fixtureGeo: "global" | "us" | undefined = "global";
  let geoRun: string | undefined;
  const pendingGeoRequests: {
    run: string;
    aggregate: { spendComplete: boolean; reservedUsd: number };
    local: { spendComplete: boolean; reservedUsd: number };
  }[] = [];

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
      assert.equal(
        request.inference_geo,
        undefined,
        "runner overrode workspace inference geography",
      );
      if (path === "/v1/messages/count_tokens") {
        countRequests++;
        if (fixtureMode === "retry" && countRequests % 2 === 0) {
          const failure = JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "fixture" },
          });
          connection.end(
            `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(failure)}\r\nConnection: close\r\n\r\n${failure}`,
          );
          return;
        }
        const body = JSON.stringify({ input_tokens: 60000 });
        connection.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        return;
      }
      assert.equal(request.fallbacks, undefined);
      assert.equal(request.cache_control.ttl, "5m");
      calls++;
      if (geoRun)
        pendingGeoRequests.push({
          run: geoRun,
          aggregate: JSON.parse(readFileSync(ledger, "utf8")).runs[geoRun],
          local: JSON.parse(
            readFileSync(resolve(geoRun, "spend-state.json"), "utf8"),
          ),
        });
      if (fixtureMode === "lost" && calls > 1) {
        connection.destroy();
        return;
      }
      const body = JSON.stringify({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content:
          fixtureMode === "done"
            ? [{ type: "text", text: "DONE cleanup fixture" }]
            : [
                {
                  type: "tool_use",
                  id: "toolu_fixture",
                  name: "js",
                  input: { code: "nodeRepl.write('cost-ledger-fixture')" },
                },
              ],
        stop_reason: fixtureMode === "done" ? "end_turn" : "tool_use",
        stop_sequence: null,
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          cache_read_input_tokens: geoRun ? 30 : 0,
          cache_creation_input_tokens: geoRun ? 40 : 0,
          ...(fixtureGeo === undefined ? {} : { inference_geo: fixtureGeo }),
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
  const ledger = resolve(directory, "ledger.json");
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
    MACOS_COMPUTER_USE_BENCHMARK_LEDGER: ledger,
  };
  const spawn = async (
    args: string[],
    log: string,
    extra: Record<string, string> = {},
  ) => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: root,
      env: { ...env, ...extra },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45000,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    await writeFile(resolve(directory, `${log}.log`), stdout + stderr);
    return { exit, stdout, stderr };
  };
  const episode = (run: string, log: string, extra = {}) =>
    spawn([import.meta.path, "child", resolve(directory, run)], log, extra);
  const spendCli = (args: string[], log: string, extra = {}) =>
    spawn([resolve(root, "eval/runner.ts"), "spend", ...args], log, extra);
  const readJson = async (path: string) =>
    JSON.parse(await readFile(path, "utf8"));
  const runs: unknown[] = [];
  let outcome = "failed";
  try {
    // A missing ledger is not $0: no model request and no run receipt.
    const missing = await episode("run-no-ledger", "run-no-ledger");
    assert.notEqual(missing.exit, 0);
    assert.match(missing.stderr, /No benchmark spend ledger/);
    assert.equal(calls, 0, "dispatched a model request with no ledger");
    assert.equal((await spendCli([], "spend-missing")).exit !== 0, true);
    const init = await spendCli(
      ["--init", "--reconciled-usd", "0", "--note", "fixture"],
      "spend-init",
    );
    assert.equal(init.exit, 0, init.stderr);
    assert.notEqual(
      (
        await spendCli(
          ["--init", "--reconciled-usd", "0", "--note", "again"],
          "spend-reinit",
        )
      ).exit,
      0,
      "--init replaced an existing ledger",
    );
    let singleCallUsd = 0;
    for (let index = 0; index < 2; index++) {
      const { exit } = await episode("run", `run-${index}`);
      runs.push({ exit, calls });
      if (index === 0) {
        const receipt = JSON.parse(
          await readFile(resolve(runDirectory, "run-result.json"), "utf8"),
        );
        assert.equal(receipt.spendComplete, false);
        assert.equal(receipt.spentUsd, null);
        assert(receipt.knownSpentUsd > 0);
        assert(receipt.reservedUsd > 0);
        singleCallUsd = receipt.knownSpentUsd;
        assert.equal(receipt.excluded[0].id, "fixture-excluded");
        assert.equal(
          (await readJson(resolve(runDirectory, "plan.json"))).excluded[0].id,
          "fixture-excluded",
        );
        assert.match(
          await readFile(resolve(runDirectory, "summary.md"), "utf8"),
          /Not run \(image-exclusion\): fixture-excluded\. Fixture reason/,
        );
        // The shared ledger shows the same pending request as the run.
        const entry = (await readJson(ledger)).runs[runDirectory];
        assert.equal(entry.spendComplete, false);
        assert.equal(entry.knownSpentUsd, receipt.knownSpentUsd);
        assert.equal(entry.reservedUsd, receipt.reservedUsd);
        assert.notEqual((await spendCli([], "spend-unresolved")).exit, 0);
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
    // A new directory (another family or --out) cannot escape the unresolved request.
    const before = calls;
    const escaped = await episode("run-other-family", "run-other-family");
    assert.notEqual(escaped.exit, 0);
    assert.match(escaped.stderr, /Unresolved model spending/);
    assert.equal(calls, before, "another family dispatched a model request");

    // A later command only gets what is left of the total, whatever --max-usd says ($2 here).
    await writeFile(
      ledger,
      JSON.stringify({
        version: 1,
        capUsd: 25,
        reconciledPriorUsd: 20,
        reconciledNote: "fixture",
        createdAt: new Date().toISOString(),
        runs: {
          "/fixture/earlier-family": {
            spendComplete: true,
            knownSpentUsd: 4.99,
            reservedUsd: 0,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const nearCap = await episode("run-near-cap", "run-near-cap");
    assert.equal(nearCap.exit, 0, nearCap.stderr);
    const capped = await readJson(
      resolve(directory, "run-near-cap/run-result.json"),
    );
    assert.equal(calls, before, "spent past the aggregate authorization");
    assert.equal(capped.maxUsd, 2);
    assert(Math.abs(capped.effectiveCapUsd - 0.01) < 1e-9);
    assert.equal(capped.spentUsd, 0);
    assert.match(capped.stopped, /aggregate \$25 benchmark authorization/);

    // Infrastructure retries are debited to the total, and across resumed commands.
    await writeFile(
      ledger,
      JSON.stringify({
        version: 1,
        capUsd: 25,
        reconciledPriorUsd: 1,
        reconciledNote: "fixture",
        createdAt: new Date().toISOString(),
        runs: {},
      }),
    );
    fixtureMode = "retry";
    countRequests = 0;
    const retried = await episode("run-retried", "run-retried");
    assert.equal(retried.exit, 0, retried.stderr);
    const retryDirectory = resolve(directory, "run-retried");
    const retryReceipt = await readJson(
      resolve(retryDirectory, "run-result.json"),
    );
    assert.equal(calls - before, 2, "expected one spending call per attempt");
    assert.equal(retryReceipt.infrastructureFailures, 1);
    assert(Math.abs(retryReceipt.spentUsd - 2 * singleCallUsd) < 1e-9);
    const total = await spendCli([], "spend-total");
    assert.equal(total.exit, 0, total.stderr);
    const status = JSON.parse(total.stdout);
    assert(Math.abs(status.spentUsd - (1 + retryReceipt.spentUsd)) < 1e-9);
    assert.deepEqual(status.unresolved, []);
    assert.equal(status.runs[retryDirectory].spendComplete, true);

    fixtureMode = "done";
    const beforeCleanup = calls;
    const cleanupRun = await episode(
      "run-cleanup-failed",
      "run-cleanup-failed",
      { MCU_EVAL_SPEND_DISPOSE_FAILURE: "1" },
    );
    assert.equal(cleanupRun.exit, 0, cleanupRun.stderr);
    assert.equal(
      calls - beforeCleanup,
      1,
      "cleanup failure replayed the settled fixture episode",
    );
    const cleanupDirectory = resolve(directory, "run-cleanup-failed");
    const cleanupResult = await readJson(
      resolve(cleanupDirectory, "run-result.json"),
    );
    const cleanupProof = await readJson(
      resolve(cleanupDirectory, "episodes/durable-spend/cleanup.json"),
    );
    const cleanupSummary = await readJson(
      resolve(cleanupDirectory, "episodes/durable-spend/summary.json"),
    );
    assert.equal(cleanupProof.priorStatus, "done");
    assert.match(
      cleanupProof.errors.join(" "),
      /fixture post-episode inventory mismatch/,
    );
    assert.equal(cleanupSummary.status, "infrastructure");
    assert.ok(cleanupSummary.usage.input > 0 && cleanupSummary.costUsd > 0);
    assert.equal(cleanupResult.infrastructureFailures, 1);
    assert.match(
      cleanupResult.stopped,
      /cleanup or integrity verification failed/,
    );
    assert.equal(cleanupResult.spendComplete, true);
    assert.ok(Math.abs(cleanupResult.spentUsd - singleCallUsd) < 1e-9);
    assert.equal(cleanupResult.knownSpentUsd, cleanupResult.spentUsd);
    const cleanupLedgerEntry = (await readJson(ledger)).runs[cleanupDirectory];
    assert.equal(cleanupLedgerEntry.spendComplete, true);
    assert.equal(cleanupLedgerEntry.knownSpentUsd, cleanupResult.spentUsd);
    assert.equal(cleanupLedgerEntry.reservedUsd, 0);
    runs.push({ cleanupProof, cleanupResult });

    // Independent fixture arithmetic for 61,024 reserved input and 64 maximum output tokens.
    const expectedReserve = 0.16852;
    for (const geo of ["global", "us", undefined] as const) {
      fixtureGeo = geo;
      const name = `run-geo-${geo ?? "missing"}`;
      geoRun = resolve(directory, name);
      const beforeGeo: number = calls;
      const result = await episode(name, name);
      assert.equal(result.exit, 0, result.stderr);
      assert.equal(calls - beforeGeo, 1, "geo response was replayed");
      const pending = pendingGeoRequests.at(-1);
      assert.equal(pending?.run, geoRun);
      assert.ok(pending);
      for (const entry of [pending.aggregate, pending.local]) {
        assert.equal(entry.spendComplete, false);
        assert.ok(Math.abs(entry.reservedUsd - expectedReserve) < 1e-12);
      }
      const receipt = await readJson(resolve(geoRun, "run-result.json"));
      const entry = (await readJson(ledger)).runs[geoRun];
      assert.equal(receipt.pricing.inferenceGeo.reservationMultiplier, 1.1);
      if (geo) {
        const expected = geo === "global" ? 0.000243 : 0.0002673;
        assert.equal(receipt.spendComplete, true);
        assert.ok(Math.abs(receipt.spentUsd - expected) < 1e-12);
        assert.equal(entry.knownSpentUsd, receipt.spentUsd);
        assert.equal(entry.reservedUsd, 0);
        const transcript = await readFile(
          resolve(geoRun, "episodes/durable-spend/transcript.jsonl"),
          "utf8",
        );
        const reply = JSON.parse(transcript.split("\n")[0]).reply;
        assert.equal(reply.inferenceGeo, geo);
        assert.ok(Math.abs(reply.costUsd - expected) < 1e-12);
      } else {
        assert.equal(receipt.spendComplete, false);
        assert.equal(receipt.spentUsd, null);
        assert.equal(receipt.reservedUsd, pending.aggregate.reservedUsd);
        assert.deepEqual(entry, pending.aggregate);
        const state = await readJson(resolve(geoRun, "spend-state.json"));
        assert.deepEqual(state, pending.local);
        const summary = await readJson(
          resolve(geoRun, "episodes/durable-spend/summary.json"),
        );
        assert.match(
          summary.error,
          /inference geography is missing or unsupported/,
        );
        assert.match(receipt.stopped, /Model request spending is unresolved/);
      }
      runs.push({ geo: geo ?? "missing", pending, receipt });
    }
    geoRun = undefined;
    const beforeBlocked = calls;
    const blockedGeo = await episode(
      "run-after-missing-geo",
      "run-after-missing-geo",
    );
    assert.notEqual(blockedGeo.exit, 0);
    assert.match(blockedGeo.stderr, /Unresolved model spending/);
    assert.equal(
      calls,
      beforeBlocked,
      "missing geography allowed another request",
    );

    // The production path cannot be redirected outside a test VM.
    const outsideVm = await spendCli([], "spend-outside-vm", {
      MACOS_COMPUTER_USE_E2E_VM: "0",
    });
    assert.notEqual(outsideVm.exit, 0);
    assert.match(outsideVm.stderr, /only change in a test VM/);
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
