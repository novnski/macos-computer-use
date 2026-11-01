// VM-only no-model release gate. Failure inventory and fixed measurement semantics are in the doc.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { type PromptWatch, startPromptWatch } from "./prompt-watch.js";
import {
  evaluate,
  externalReceipts,
  markdown,
  summary,
} from "./rust-release-performance-gate.js";
import {
  command,
  digest,
  type Gate,
  type Idle,
  json,
  type Prepared,
  prepare,
  protocol,
  type Role,
  type RuntimeSample,
  verifyBaseline,
  verifyCandidate,
  verifyPrepared,
  vmIdentity,
} from "./rust-release-performance-model.js";
import {
  attribution,
  idle,
  processProbe,
  topology,
  usage,
} from "./rust-release-performance-resources.js";
import {
  correlateGateway,
  renderingEvidence,
  telemetryEvidence,
} from "./rust-release-performance-telemetry.js";
import {
  type Lane,
  measureGateway,
  measureStarts,
  startLane,
} from "./rust-release-performance-transport.js";

const root = resolve(import.meta.dir, "..");
if (process.argv.includes("--prepare")) {
  const result = await prepare(root, process.argv.slice(2));
  console.log(
    JSON.stringify({
      prepared: true,
      sourceCommit: result.candidateSourceCommit,
      sourceFiles: result.sourceFiles.length,
    }),
  );
} else {
  assert.equal(
    process.argv.length,
    2,
    "Runtime protocol is fixed; use documented staging variables, not timing overrides",
  );
  const vm = await vmIdentity();
  const runId = randomUUID();
  const artifact = resolve(root, `artifacts/rust-release-performance-${runId}`);
  await mkdir(artifact, { recursive: true, mode: 0o700 });
  const sockets = await mkdtemp("/tmp/mcu-release-perf-");
  const candidate = resolve(
    process.env.MACOS_COMPUTER_USE_PERF_CANDIDATE_APP ??
      resolve(root, "build/macOS Computer Use Worker.app"),
  );
  const baseline = resolve(
    process.env.MACOS_COMPUTER_USE_PERF_BASELINE_ROOT ??
      resolve(root, "build/rust-release-performance/baseline"),
  );
  const proofDirectory = resolve(
    process.env.MACOS_COMPUTER_USE_PERF_PROVENANCE ??
      resolve(root, "build/rust-release-performance/provenance"),
  );
  const samples: RuntimeSample[] = [],
    idles: Idle[] = [],
    gates: Gate[] = [],
    lanes: Record<string, unknown>[] = [],
    attributions: Awaited<ReturnType<typeof attribution>>[] = [];
  const report: Record<string, unknown> = {
    suite: "rust-release-performance",
    version: 1,
    runId,
    startedAt: new Date().toISOString(),
    outcome: "blocked",
    vm,
    protocol,
    artifact,
    runner: {
      pid: process.pid,
      runtime: `Bun ${Bun.version}`,
      paidModelCalls: 0,
      initialLoad: loadavg(),
    },
    candidate,
    baseline,
    sockets,
    sourceAttribution:
      "Frozen baseline source attribution is retained verbatim, never upgraded to a verified source build",
  };
  await json(resolve(artifact, "result.pending.json"), report);
  let proof: Prepared | undefined;
  let selected: Awaited<ReturnType<typeof verifyCandidate>> | undefined;
  let frozen: Awaited<ReturnType<typeof verifyBaseline>> | undefined;
  let active: Lane | undefined;
  let allClean = true;
  let node = "";
  let watch: PromptWatch | undefined;
  try {
    watch = await startPromptWatch(root, [
      "dev.novnski.macos-computer-use.worker",
    ]);
    selected = await verifyCandidate(candidate);
    report.candidateIdentity = selected;
    if (existsSync(resolve(baseline, "baseline-manifest.json"))) {
      try {
        frozen = await verifyBaseline(baseline);
        report.baselineIdentity = frozen;
      } catch (error) {
        gates.push({
          name: "baseline_identity",
          status: "failed",
          requirement: "Exact frozen baseline bytes/signature",
          detail: String(error),
        });
      }
    } else
      gates.push({
        name: "baseline_identity",
        status: "blocked",
        requirement: "Fresh same-VM frozen baseline comparison",
        detail: "Frozen baseline is not staged",
      });
    if (frozen) {
      node =
        Bun.which(
          process.env.MACOS_COMPUTER_USE_PERF_BASELINE_NODE ?? "node",
        ) ?? "";
      assert.ok(node, "Prepared guest Node required for frozen legacy runtime");
      node = await realpath(node);
      const version = (await command(node, ["--version"])).stdout.trim();
      assert.match(
        version,
        /^v(?:2[2-5])\./,
        "Frozen runtime requires guest Node22-25",
      );
      report.guestBaselineNode = {
        path: node,
        version,
        ...(await digest(node)),
        hostBinaryWasCopied: false,
      };
    }
    if (existsSync(resolve(proofDirectory, "provenance.json"))) {
      proof = await verifyPrepared(
        proofDirectory,
        candidate,
        frozen?.manifestDigest.sha256,
      );
      report.sourceProvenance = proof;
    } else
      gates.push({
        name: "source_provenance",
        status: "blocked",
        requirement: "Build-bound source/probe ownership evidence",
        detail: "Run source-only --prepare and stage its directory",
      });
    const probe = await processProbe(root, artifact);
    report.resourceProbe = probe;
    for (let round = 0; round < protocol.rounds; round++) {
      const order: Role[] = frozen
        ? round === 0
          ? ["baseline", "candidate"]
          : ["candidate", "baseline"]
        : ["candidate"];
      for (const role of order) {
        assert.deepEqual(
          await vmIdentity(),
          vm,
          "VM/boot changed during comparative run",
        );
        const directory = resolve(artifact, `${role}-${round}`);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        try {
          active = await startLane({
            root,
            role,
            round,
            candidate,
            baseline,
            node,
            directory,
            sockets: resolve(sockets, `${role[0]}${round}`),
          });
          const appUsage = await usage(probe.binary, active.appPid);
          assert.equal(
            await realpath(appUsage.executable),
            await realpath(
              resolve(active.app, "Contents/MacOS/macos-computer-use-worker"),
            ),
          );
          const initialTopology = await topology({
            probe: probe.binary,
            app: active.app,
            appPid: active.appPid,
            clientPids: [active.direct.pid],
            allowedRuntimeRoots: [candidate, ...(frozen ? [baseline] : [])],
          });
          const listed = await active.direct.client.listTools();
          assert.ok(!listed.nextCursor, "Catalog unexpectedly paginated");
          const catalog = {
            bytes: Buffer.byteLength(JSON.stringify(listed)),
            tools: listed.tools.map((tool) => ({
              name: tool.name,
              bytes: Buffer.byteLength(JSON.stringify(tool)),
            })),
            sha256: (await import("./rust-release-performance-model.js")).hash(
              JSON.stringify(listed),
            ),
          };
          const starts = await measureStarts(active);
          samples.push(...starts);
          await json(resolve(directory, "startup.json"), starts);
          await Bun.sleep(protocol.settleMs);
          const beforeIdle = await topology({
            probe: probe.binary,
            app: active.app,
            appPid: active.appPid,
            clientPids: [active.direct.pid],
            allowedRuntimeRoots: [candidate, ...(frozen ? [baseline] : [])],
          });
          const idleSamples = await idle({
            probe: probe.binary,
            pids: beforeIdle.processes.map((process) => process.pid),
            role,
            round,
            directory,
          });
          idles.push(...idleSamples);
          const memory = [];
          for (const pid of beforeIdle.processes.map(
            (process) => process.pid,
          )) {
            const evidence = await attribution(
              pid,
              resolve(directory, `process-${pid}`),
            );
            memory.push(evidence);
            if (role === "candidate") attributions.push(evidence);
          }
          const gateway = await measureGateway(active);
          await correlateGateway(active, gateway);
          samples.push(...gateway);
          await json(resolve(directory, "gateway.json"), gateway);
          const gatewayTopology = await topology({
            probe: probe.binary,
            app: active.app,
            appPid: active.appPid,
            clientPids: [active.direct.pid, active.gateway?.pid ?? 0],
            extraPids: [active.gatewayPid ?? 0, active.gatewayServerPid ?? 0],
            allowedRuntimeRoots: [candidate, ...(frozen ? [baseline] : [])],
          });
          lanes.push({
            role,
            round,
            coldReadyMs: active.coldReadyMs,
            publicCommands: {
              direct: active.directCommand.command,
              directArgs: active.directCommand.args,
              gateway: active.gatewayCommand.command,
              gatewayArgs: active.gatewayCommand.args,
            },
            appPid: active.appPid,
            directPid: active.direct.pid,
            initialTopology,
            directTopology: beforeIdle,
            gatewayTopology,
            catalog,
            memory,
            appUsage,
            idleMemoryGroups: {
              sharedApp: {
                pid: active.appPid,
                footprintBytes: idleSamples.map(
                  (sample) =>
                    sample.processes.find(
                      (value) => value.after.pid === active?.appPid,
                    )?.after.footprintBytes,
                ),
              },
              perClient: beforeIdle.perClientMcp.map((client) => ({
                pid: client.pid,
                productPids: client.pids,
                footprintBytes: idleSamples.map((sample) =>
                  sample.processes
                    .filter((value) => client.pids.includes(value.after.pid))
                    .reduce(
                      (sum, value) => sum + value.after.footprintBytes,
                      0,
                    ),
                ),
              })),
              accounting:
                "Shared app fixed cost and per-client process footprint are separate charged ledgers; do not sum allocator/GPU categories again",
            },
            traceFiles:
              "private metadata-only trace*.jsonl files in lane directory",
            baselineTimingQuantizationMs: role === "baseline" ? 0.1 : 0,
            loadAtEnd: loadavg(),
          });
        } catch (error) {
          for (const file of [
            "startup-attempts.json",
            "gateway-attempts.json",
          ]) {
            try {
              const partial = JSON.parse(
                await readFile(resolve(directory, file), "utf8"),
              ) as RuntimeSample[];
              for (const sample of partial) {
                assert.equal(sample.role, role);
                assert.equal(sample.round, round);
                if (
                  !samples.some(
                    (existing) =>
                      existing.role === role &&
                      existing.round === round &&
                      existing.kind === sample.kind &&
                      existing.index === sample.index,
                  )
                )
                  samples.push(sample);
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                gates.push({
                  name: `evidence_${role}_${round}_${file}`,
                  status: "failed",
                  requirement: "Measured attempts retained intact",
                  detail: String(error),
                });
            }
          }
          gates.push({
            name: `runtime_${role}_${round}`,
            status: "failed",
            requirement: "All real runtime samples succeed without filtering",
            detail: String(error),
          });
          if (!active) allClean = false;
        } finally {
          if (active) {
            try {
              await active.close();
            } catch (error) {
              allClean = false;
              gates.push({
                name: `cleanup_${role}_${round}`,
                status: "failed",
                requirement:
                  "Stop only owned processes without replay or forced app kill",
                detail: String(error),
              });
            }
            lanes.push({ role, round, cleanup: active.cleanup });
            active = undefined;
          }
          await json(resolve(artifact, "result.pending.json"), {
            ...report,
            samples,
            idles,
            lanes,
            gates,
          });
        }
        if (!allClean) break;
      }
      if (!allClean) break;
    }
    gates.push(...evaluate(samples, idles, lanes, attributions));
    const telemetry = await telemetryEvidence(proofDirectory, proof, artifact);
    gates.push(...telemetry.gates);
    report.telemetry = telemetry;
    const rendering = await renderingEvidence(
      proofDirectory,
      proof,
      attributions.map((value) => ({
        pid: value.pid,
        displayLinkStackLines: value.displayLinkStackLines,
      })),
    );
    gates.push(rendering.gate);
    gates.push(
      ...(await externalReceipts(root, selected.main.sha256, artifact)),
    );
    if (frozen) await verifyBaseline(baseline);
    assert.deepEqual(
      await vmIdentity(),
      vm,
      "VM boot changed before final comparison",
    );
    report.comparison = {
      startup: summary(samples, "initialize"),
      gateway: summary(samples, "gateway"),
      idle: idles,
      layout:
        "Baseline/candidate, then candidate/baseline, same boot; no imported timings",
    };
  } catch (error) {
    gates.push({
      name: "gate_execution",
      status: "failed",
      requirement: "Verified real runtime evidence",
      detail: String(error),
    });
  } finally {
    if (active) {
      try {
        await active.close();
      } catch {
        allClean = false;
      }
    }
    let watched: Awaited<ReturnType<PromptWatch["stop"]>> = {
      prompts: [],
      setupWindows: [],
      otherWindows: [],
      frontmost: [],
      started: false,
    };
    try {
      if (watch) watched = await watch.stop();
    } catch (error) {
      gates.push({
        name: "prompt_watch",
        status: "failed",
        requirement: "Actual quiet headed observation",
        detail: String(error),
      });
    }
    await json(resolve(artifact, "prompt-watch.json"), watched);
    gates.push({
      name: "quiet_headed_runtime",
      status:
        watched.started &&
        watched.prompts.length === 0 &&
        watched.setupWindows.length === 0 &&
        watched.frontmost.length === 0
          ? "passed"
          : "failed",
      requirement:
        "No permission/setup prompts or worker activation during idle profiling",
      actual: {
        started: watched.started,
        prompts: watched.prompts.length,
        setupWindows: watched.setupWindows.length,
        frontmost: watched.frontmost.length,
      },
    });
    if (allClean) await rm(sockets, { recursive: true, force: true });
    const outcome = gates.some((gate) => gate.status === "failed")
      ? "failed"
      : gates.some((gate) => gate.status === "blocked")
        ? "blocked"
        : "passed";
    Object.assign(report, {
      outcome,
      finishedAt: new Date().toISOString(),
      samples,
      idles,
      lanes,
      gates,
      cleanup: {
        allOwnedProcessesConfirmed: allClean,
        socketDirectoryRemoved: allClean,
      },
    });
    await json(resolve(artifact, "result.pending.json"), report);
    await rename(
      resolve(artifact, "result.pending.json"),
      resolve(artifact, "result.json"),
    );
    await writeFile(resolve(artifact, "report.md"), markdown(report, gates), {
      mode: 0o600,
    });
    console.log(
      JSON.stringify({
        outcome,
        artifact,
        passed: gates.filter((gate) => gate.status === "passed").length,
        failed: gates.filter((gate) => gate.status === "failed").length,
        blocked: gates.filter((gate) => gate.status === "blocked").length,
      }),
    );
    process.exitCode = outcome === "passed" ? 0 : 1;
  }
}
