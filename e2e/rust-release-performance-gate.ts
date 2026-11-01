// Strict release evaluation; measurements are never rounded or repaired before gate comparison.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { allSuites, explicitSuites } from "../scripts/vm-e2e-suites.js";
import {
  digest,
  type Gate,
  type Idle,
  json,
  object,
  protocol,
  type RuntimeSample,
  stats,
} from "./rust-release-performance-model.js";
import type { attribution } from "./rust-release-performance-resources.js";
export function evaluate(
  samples: RuntimeSample[],
  idles: Idle[],
  lanes: Record<string, unknown>[],
  attributions: Awaited<ReturnType<typeof attribution>>[],
): Gate[] {
  const gates: Gate[] = [];
  const baselineSamples = samples.filter(
    (sample) => sample.role === "baseline",
  );
  const expectedBaseline =
    protocol.rounds *
    (protocol.measuredStartsPerRound + protocol.measuredGatewayCallsPerRound);
  gates.push({
    name: "baseline_comparison_runtime",
    status:
      baselineSamples.length === 0
        ? "blocked"
        : baselineSamples.length === expectedBaseline &&
            baselineSamples.every((sample) => sample.ok)
          ? "passed"
          : "failed",
    requirement:
      "Fresh same-boot frozen runtime, all expected measured attempts retained",
    actual: {
      attempts: baselineSamples.length,
      expected: expectedBaseline,
      failed: baselineSamples.filter((sample) => !sample.ok).length,
    },
  });
  const candidateStarts = samples.filter(
    (sample) => sample.role === "candidate" && sample.kind === "initialize",
  );
  const expectedStarts = protocol.rounds * protocol.measuredStartsPerRound;
  gates.push({
    name: "direct_mcp_ready",
    status:
      candidateStarts.length === expectedStarts &&
      candidateStarts.every((sample) => sample.ok) &&
      stats(candidateStarts.map((sample) => sample.wallMs)).p95 <
        protocol.startupP95Ms
        ? "passed"
        : "failed",
    requirement:
      "Fresh signed public mcu mcp initialize-response upper bound p95 <50ms",
    actual: candidateStarts.length
      ? {
          ...stats(candidateStarts.map((sample) => sample.wallMs)),
          failed: candidateStarts.filter((sample) => !sample.ok).length,
          appCondition: "headed app warm; cold app cost reported separately",
        }
      : { samples: 0 },
  });
  const candidateGateway = samples.filter(
    (sample) => sample.role === "candidate" && sample.kind === "gateway",
  );
  const measuredGateway = candidateGateway.filter(
    (sample) => sample.ok && sample.overheadMs !== undefined,
  );
  const expectedGateway =
    protocol.rounds * protocol.measuredGatewayCallsPerRound;
  gates.push({
    name: "warm_gateway_overhead",
    status:
      candidateGateway.length === expectedGateway &&
      measuredGateway.length === expectedGateway &&
      measuredGateway.every((sample) => (sample.overheadMs as number) >= 0) &&
      stats(measuredGateway.map((sample) => sample.overheadMs as number)).p95 <
        protocol.gatewayP95Ms
        ? "passed"
        : "failed",
    requirement:
      "Warm public gateway call wall minus same-trace upstream tool p95 <2ms",
    actual: measuredGateway.length
      ? {
          ...stats(
            measuredGateway.map((sample) => sample.overheadMs as number),
          ),
          failed: candidateGateway.filter((sample) => !sample.ok).length,
          proxyOverhead: stats(
            measuredGateway.map(
              (sample) =>
                (sample.proxyMs as number) - (sample.upstreamMs as number),
            ),
          ),
        }
      : { samples: 0 },
  });
  const directLanes = lanes
    .filter((lane) => lane.role === "candidate" && lane.directTopology)
    .map((lane) => object(lane.directTopology));
  const correctTopology =
    directLanes.length === protocol.rounds &&
    directLanes.every(
      (topology) =>
        topology.sharedApps === protocol.sharedApps &&
        (topology.perClientMcp as { processes: number }[]).every(
          (client) => client.processes === protocol.mcpProcessesPerClient,
        ) &&
        topology.total ===
          protocol.sharedApps + protocol.mcpProcessesPerClient &&
        (topology.unexpected as unknown[]).length === 0,
    );
  gates.push({
    name: "direct_process_topology",
    status: correctTopology ? "passed" : "failed",
    requirement:
      "User-approved one shared app + one persistent MCP process per direct client; report both",
    actual: directLanes,
  });
  const allCandidateTopologies = lanes
    .filter((lane) => lane.role === "candidate" && lane.directTopology)
    .flatMap((lane) => [
      object(lane.initialTopology),
      object(lane.directTopology),
      object(lane.gatewayTopology),
    ]);
  gates.push({
    name: "no_node_bun_in_product",
    status:
      allCandidateTopologies.length > 0 &&
      allCandidateTopologies.every(
        (value) => (value.nodeOrBun as unknown[]).length === 0,
      )
        ? "passed"
        : "failed",
    requirement:
      "No Node/Bun process in any observed candidate product topology",
    actual: allCandidateTopologies.map((value) => ({
      total: value.total,
      nodeOrBun: value.nodeOrBun,
      excluded: value.excluded,
    })),
  });
  for (const metric of [
    "cpuPercent",
    "packageWakeupsPerSecond",
    "interruptWakeupsPerSecond",
  ] as const) {
    const before = idles
      .filter((value) => value.role === "baseline")
      .map((value) => value[metric]);
    const after = idles
      .filter((value) => value.role === "candidate")
      .map((value) => value[metric]);
    gates.push({
      name: `idle_${metric}`,
      status:
        !before.length || !after.length
          ? "blocked"
          : stats(after).p95 <= stats(before).p95
            ? "passed"
            : "failed",
      requirement:
        "Same-boot headed idle p95 no worse than frozen baseline; no noise allowance",
      actual: {
        baseline: before.length ? stats(before) : null,
        candidate: after.length ? stats(after) : null,
        windowsMs: protocol.idleWindowMs,
        accounting:
          "All owned product processes; per-PID physical/CPU/wakeup samples retained",
      },
    });
  }
  gates.push({
    name: "physical_allocator_graphics",
    status:
      attributions.length > 0 && attributions.every((value) => value.complete)
        ? "passed"
        : "blocked",
    requirement:
      "Physical footprint plus actual allocator/graphics attribution, never RSS alone",
    actual: {
      attributions,
      footprintSamples: idles
        .filter((row) => row.role === "candidate")
        .map((row) => ({
          round: row.round,
          index: row.index,
          chargedProcessSumBytes: row.footprintBytes,
          perProcess: row.processes.map((value) => ({
            pid: value.after.pid,
            footprintBytes: value.after.footprintBytes,
          })),
        })),
    },
  });
  const budgetFailures = lanes
    .filter((lane) => lane.role === "candidate" && lane.catalog)
    .flatMap((lane) => {
      const catalog = object(lane.catalog);
      return [
        Number(catalog.bytes) > 45000
          ? `core ${catalog.bytes}>45000`
          : undefined,
        ...(catalog.tools as { name: string; bytes: number }[]).flatMap(
          (tool) => {
            const cap =
              (
                {
                  macos_batch: 7000,
                  macos_teach: 6500,
                  macos_wait: 5000,
                } as Record<string, number>
              )[tool.name] ?? 4000;
            return tool.bytes > cap
              ? [`${tool.name} ${tool.bytes}>${cap}`]
              : [];
          },
        ),
      ].filter(Boolean);
    });
  gates.push({
    name: "public_core_token_budget",
    status:
      lanes.some((lane) => lane.role === "candidate" && lane.catalog) &&
      budgetFailures.length === 0
        ? "passed"
        : "failed",
    requirement: "Existing core <=45000 bytes and existing per-tool caps",
    actual: budgetFailures,
  });
  return gates;
}
export function summary(samples: RuntimeSample[], kind: RuntimeSample["kind"]) {
  return Object.fromEntries(
    (["baseline", "candidate"] as const).map((role) => {
      const rows = samples.filter(
        (sample) => sample.role === role && sample.kind === kind,
      );
      const overhead = rows.filter(
        (sample) =>
          sample.ok &&
          typeof sample.overheadMs === "number" &&
          sample.overheadMs >= 0,
      );
      return [
        role,
        {
          attempts: rows.length,
          failed: rows.filter((sample) => !sample.ok).length,
          wall: rows.length ? stats(rows.map((sample) => sample.wallMs)) : null,
          overhead: overhead.length
            ? stats(overhead.map((sample) => sample.overheadMs as number))
            : null,
        },
      ];
    }),
  );
}
export async function externalReceipts(
  root: string,
  candidateHash: string,
  artifact: string,
): Promise<Gate[]> {
  const gates: Gate[] = [];
  const build = process.env.MACOS_COMPUTER_USE_PERF_BUILD_RECEIPT;
  if (!build)
    gates.push({
      name: "incremental_build",
      status: "blocked",
      requirement: "Guarded product build after one crate edit <10000ms",
      detail:
        "Runtime gate performs no product/source builds; integration build receipt is required",
    });
  else {
    const receipt = object(JSON.parse(await readFile(build, "utf8")));
    assert.equal(receipt.candidateMainSha256, candidateHash);
    const samples = receipt.incremental as Record<string, unknown>[];
    assert.ok(Array.isArray(samples) && samples.length > 0);
    const productNames = [
      "mcu-app",
      "mcu-server",
      "mcu-gateway",
      "mcu",
      "mcu-scripts",
      "mcu-browser-host",
      "mcu-substitution-guard",
    ];
    const measurements = [];
    for (const sample of samples) {
      const log = object(sample.log);
      assert.equal(
        (await digest(resolve(build, "..", String(log.path)))).sha256,
        log.sha256,
      );
      const edit = object(sample.edit),
        crate = String(sample.crate),
        argv = sample.command;
      const outputs = sample.outputs as {
        name: string;
        sha256: string;
        bytes: number;
      }[];
      const realBuild =
        Array.isArray(argv) &&
        argv.map(String).join(" ").includes("build:rust") &&
        !argv.map(String).includes("check");
      const restored =
        /^[0-9a-f]{64}$/.test(String(edit.beforeSha256)) &&
        edit.beforeSha256 !== edit.editedSha256 &&
        edit.restoredSha256 === edit.beforeSha256 &&
        String(edit.path).startsWith(`crates/${crate}/src/`) &&
        String(edit.path).endsWith(".rs");
      const completeProducts =
        Array.isArray(outputs) &&
        productNames.every((name) =>
          outputs.some(
            (output) =>
              output.name === name &&
              /^[0-9a-f]{64}$/.test(output.sha256) &&
              output.bytes > 0,
          ),
        );
      const valid =
        sample.guarded === true &&
        sample.kind === "one_crate_edit" &&
        crate.startsWith("mcu-") &&
        sample.profile === "dev" &&
        typeof sample.architecture === "string" &&
        sample.architecture.length > 0 &&
        sample.clean === false &&
        sample.exitCode === 0 &&
        typeof sample.wallMs === "number" &&
        Number.isFinite(sample.wallMs) &&
        sample.wallMs >= 0 &&
        realBuild &&
        restored &&
        completeProducts;
      measurements.push({
        crate,
        profile: sample.profile,
        architecture: sample.architecture,
        wallMs: sample.wallMs,
        valid,
        command: argv,
        edit,
        outputs,
      });
    }
    const engine = measurements.filter(
      (sample) => sample.crate === "mcu-engine",
    );
    gates.push({
      name: "incremental_build",
      status:
        engine.length === 0
          ? "blocked"
          : measurements.every((sample) => sample.valid) &&
              engine.every(
                (sample) => Number(sample.wallMs) < protocol.incrementalBuildMs,
              )
            ? "passed"
            : "failed",
      requirement:
        "Representative real mcu-engine edit, guarded dev workspace PRODUCT build <10000ms; CLI-only does not qualify",
      actual: {
        measurements,
        packaging: receipt.packaging,
        cleanReleaseBuilds: receipt.cleanReleaseBuilds,
      },
      detail:
        "Profile/architecture are explicit. Thin-LTO release/universal packaging is reported separately, never implied by favorable dev latency.",
    });
    const packaging = object(receipt.packaging);
    const packageLog = object(packaging.log);
    let packagingValid =
      packaging.scope === "full_app_build_and_sign" &&
      packaging.profile === "release" &&
      Array.isArray(packaging.command) &&
      Array.isArray(packaging.architectures) &&
      packaging.architectures.length > 0 &&
      typeof packaging.wallMs === "number" &&
      Number.isFinite(packaging.wallMs) &&
      packaging.wallMs >= 0;
    if (packagingValid)
      packagingValid =
        (await digest(resolve(build, "..", String(packageLog.path)))).sha256 ===
        packageLog.sha256;
    gates.push({
      name: "full_packaging_wall",
      status: packagingValid ? "passed" : "blocked",
      requirement:
        "Whole product app compile/resource/sign/package wall time recorded separately",
      actual: packaging,
    });
    const releases = receipt.releaseBuilds as
      | Record<string, unknown>[]
      | undefined;
    let releaseValid = Array.isArray(releases) && releases.length >= 2;
    if (releases)
      for (const release of releases) {
        const log = object(release.log);
        releaseValid &&=
          release.profile === "release" &&
          release.sourceState === "clean_committed" &&
          typeof release.cacheState === "string" &&
          typeof release.architecture === "string" &&
          typeof release.wallMs === "number" &&
          Number.isFinite(release.wallMs) &&
          release.wallMs >= 0 &&
          (await digest(resolve(build, "..", String(log.path)))).sha256 ===
            log.sha256;
      }
    gates.push({
      name: "release_architecture_build_records",
      status: releaseValid ? "passed" : "blocked",
      requirement:
        "Both architecture release build clocks/source/cache state recorded; not incremental latency",
      actual: releases ?? null,
    });
    await json(resolve(artifact, "bound-build-receipt.json"), receipt);
  }
  const regression = process.env.MACOS_COMPUTER_USE_PERF_REGRESSION_RECEIPT;
  if (!regression)
    gates.push({
      name: "existing_native_regressions",
      status: "blocked",
      requirement:
        "Existing complete configured default suite matrix passes on exact candidate bytes",
      detail:
        "Source-bound integration regression receipt is required; prior d8fe results do not satisfy Rust acceptance",
    });
  else {
    const receipt = object(JSON.parse(await readFile(regression, "utf8")));
    assert.equal(receipt.candidateMainSha256, candidateHash);
    assert.equal(
      receipt.suiteRegistrySha256,
      (await digest(resolve(root, "scripts/vm-e2e-suites.ts"))).sha256,
    );
    const expected = Object.keys(allSuites)
      .filter(
        (name) =>
          !explicitSuites.has(name) && name !== "rust-release-performance",
      )
      .sort();
    const suites = receipt.suites as {
      name: string;
      outcome: string;
      artifact: { path: string; sha256: string };
    }[];
    assert.ok(Array.isArray(suites));
    assert.deepEqual(suites.map((suite) => suite.name).sort(), expected);
    for (const suite of suites)
      assert.equal(
        (await digest(resolve(regression, "..", suite.artifact.path))).sha256,
        suite.artifact.sha256,
      );
    gates.push({
      name: "existing_native_regressions",
      status: suites.every((suite) => suite.outcome === "passed")
        ? "passed"
        : "failed",
      requirement:
        "Full current default suite registry, exact artifact hashes and candidate bytes",
      actual: {
        suites: suites.length,
        receiptDigest: await digest(regression),
      },
    });
    await json(resolve(artifact, "bound-regression-receipt.json"), receipt);
  }
  return gates;
}
export function markdown(report: Record<string, unknown>, gates: Gate[]) {
  const safe = (value: string) =>
    value.replaceAll("|", "\\|").replaceAll("\n", " ");
  return `# Rust release performance\n\nOutcome: **${report.outcome}**. No paid models were invoked.\n\n| Gate | Result | Requirement |\n| --- | --- | --- |\n${gates.map((gate) => `| ${safe(gate.name)} | ${gate.status} | ${safe(gate.requirement)} |`).join("\n")}\n\nRaw samples, exact commands/provenance, CPU/wakeup deltas, physical-footprint snapshots,\nallocator/graphics reports and cleanup evidence are in result.json and the private lane files.\nThe approved process target is one shared app plus one MCP process per direct client; both\ncounts and per-PID memory remain visible. Runner Bun and profiling tools are excluded.\nWarm gateway overhead subtracts the same request's upstream span, never a separate estimate.\nMissing evidence remains blocked and failed attempts remain failures.\n`;
}
