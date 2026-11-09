// Real shared telemetry producer plus source-bound writer ownership and correlated gateway spans.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  command,
  digest,
  type Gate,
  object,
  type Prepared,
  protocol,
  type RuntimeSample,
  type Span,
} from "./rust-release-performance-model.js";
import type { Lane } from "./rust-release-performance-transport.js";

const tool = "macos_list_apps";
// Audited normal event/span producers only enqueue through try_update and try_send.
// Disk writes belong to the dedicated writer or explicit lifecycle/panic terminal paths.
// Changed source needs a renewed synchronous-call-path audit before updating these hashes.
const auditedTelemetry: Record<string, string> = {
  "source/crates/mcu-telemetry/src/lib.rs":
    "912e0a48e9c2e2a42e34ea9d2fdb86f98df16d49451cab7d8218ec55a71c3704",
  "source/crates/mcu-telemetry/src/storage.rs":
    "81c4ff735d69c61964ea828568acc95d7201987ee23b511de9b959954d63f12d",
  "source/crates/mcu-telemetry/src/terminal.rs":
    "870485e2f9034968ef59f0e0e0fa783cf75b072aa99d996982572a333f3e6a1f",
};

export async function traces(directory: string): Promise<Span[]> {
  const events: Span[] = [];
  for (const name of await readdir(directory)) {
    if (!/^trace\..*jsonl(?:\.[0-9]+)?$/.test(name)) continue;
    const text = await readFile(resolve(directory, name), "utf8");
    assert.ok(
      Buffer.byteLength(text) <= 16 * 1024 * 1024,
      "Trace evidence exceeded bound",
    );
    for (const line of text.split("\n").slice(0, -1)) {
      if (line) events.push(JSON.parse(line) as Span);
    }
  }
  return events;
}
export async function correlateGateway(lane: Lane, samples: RuntimeSample[]) {
  if (lane.role !== "candidate") return;
  const deadline = Date.now() + 5000;
  let events: Span[] = [];
  do {
    events = await traces(lane.directory);
    if (
      samples.every(
        (sample) =>
          !sample.ok ||
          events.some(
            (event) =>
              event.event === "span_end" &&
              event.traceId === sample.traceId &&
              event.component === "mcu-gateway-proxy",
          ),
      )
    )
      break;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  lane.traces = events;
  for (const sample of samples.filter((sample) => sample.ok)) {
    try {
      const matched = events.filter(
        (event) =>
          event.traceId === sample.traceId && event.event === "span_end",
      );
      const unique = (component: string, operation: string) => {
        const rows = matched.filter(
          (event) =>
            event.component === component &&
            event.fields?.operation === operation,
        );
        assert.equal(rows.length, 1, `Missing/duplicate ${component} span`);
        assert.equal(rows[0].schemaVersion, 2);
        assert.equal(rows[0].fields?.outcome, "success");
        assert.ok(Number.isFinite(rows[0].fields?.durationMs));
        return rows[0];
      };
      const proxy = unique("mcu-gateway-proxy", `mcp.${tool}`),
        daemon = unique("mcu-gateway-daemon", `gateway.${tool}`),
        server = unique("mcu-server", `mcp.${tool}`);
      assert.equal(daemon.parentSpanId, proxy.spanId);
      assert.equal(server.parentSpanId, daemon.spanId);
      assert.ok(
        matched.every(
          (event) =>
            typeof event.droppedTotal === "number" && event.droppedTotal === 0,
        ),
        "Dropped telemetry in matched trace",
      );
      sample.upstreamMs = server.fields?.durationMs;
      sample.proxyMs = proxy.fields?.durationMs;
      assert.ok(
        sample.upstreamMs !== undefined && sample.proxyMs !== undefined,
      );
      sample.overheadMs = sample.wallMs - sample.upstreamMs;
      assert.ok(
        sample.overheadMs >= 0 && sample.proxyMs >= sample.upstreamMs,
        "Negative correlated gateway overhead",
      );
    } catch (error) {
      sample.ok = false;
      sample.error = String(error);
    }
  }
}
export async function telemetryEvidence(
  directory: string,
  proof: Prepared | undefined,
  output: string,
) {
  const gates: Gate[] = [];
  if (!proof) {
    gates.push(
      {
        name: "telemetry_producer",
        status: "blocked",
        requirement: "Real shared producer p95 <250us with bound source/binary",
        detail: "No prepared source/probe provenance",
      },
      {
        name: "telemetry_action_io",
        status: "blocked",
        requirement: "No disk I/O on TELEMETRY event emission path",
        detail: "No build-bound source ownership evidence",
      },
    );
    return { gates };
  }
  const source = (path: string) =>
    readFile(resolve(directory, "source", path), "utf8");
  const library = await source("crates/mcu-telemetry/src/lib.rs"),
    storage = await source("crates/mcu-telemetry/src/storage.rs");
  const enqueue = library.slice(
    library.indexOf("    fn enqueue("),
    library.indexOf("pub struct EventBuilder"),
  );
  const emit = library.slice(
    library.indexOf("    pub fn emit(self)"),
    library.indexOf("pub struct Span"),
  );
  const producerKnown =
    enqueue.includes(".try_send(WriterMessage::Event") &&
    enqueue.includes(".try_update(") &&
    emit.includes("self.telemetry.enqueue(self.event)") &&
    !/File::|OpenOptions|write_all|sync_all|\.flush\(|println!|eprintln!|\.record\(/.test(
      enqueue + emit,
    );
  const writerKnown =
    library.includes('.name(format!("mcu-telemetry-') &&
    library.includes("writer_loop(receiver, config, file, counters, fault)") &&
    storage.includes("pub(super) fn writer_loop(");
  const auditedSourcesMatch = Object.entries(auditedTelemetry).every(
    ([path, sha]) =>
      proof.sourceFiles.some(
        (file) => file.path === path && file.sha256 === sha,
      ),
  );
  const ownership = {
    producerFunction:
      "Telemetry::enqueue / EventBuilder::emit / Span::emit_end",
    emission: "bounded sync_channel::try_send and atomic counters",
    writer: "dedicated mcu-telemetry-PID thread -> storage::writer_loop",
    excluded:
      "Startup file opening and clean/panic terminal writes are lifecycle I/O, not tool event emission",
    sourceFiles: proof.sourceFiles.filter((file) =>
      file.path.startsWith("source/crates/mcu-telemetry/"),
    ),
    sourceCommit: proof.candidateSourceCommit,
    producerKnown,
    writerKnown,
    auditedSourcesMatch,
  };
  await writeFile(
    resolve(output, "telemetry-ownership.json"),
    `${JSON.stringify(ownership, null, 2)}\n`,
    { mode: 0o600 },
  );
  gates.push({
    name: "telemetry_action_io",
    status:
      producerKnown && writerKnown && auditedSourcesMatch
        ? "passed"
        : "blocked",
    requirement: "No disk I/O on the TELEMETRY producer path",
    actual: ownership,
    detail:
      producerKnown && writerKnown && auditedSourcesMatch
        ? "Source-bound producer ownership; native input/paste/download locks are outside this requirement"
        : "Shared telemetry source changed; producer/writer ownership needs a renewed audit",
  });
  if (!proof.telemetryProbe) {
    gates.push({
      name: "telemetry_producer",
      status: "blocked",
      requirement: "Real shared producer p95 <250us",
      detail: "Source-only staging has no actual telemetry probe",
    });
    return { gates, ownership };
  }
  const probe = proof.telemetryProbe;
  const path = resolve(directory, probe.file);
  assert.equal((await digest(path)).sha256, probe.sha256);
  const trace = resolve(output, "telemetry-burst.jsonl");
  const response = await command(path, ["burst"], {
    env: {
      ...process.env,
      MACOS_COMPUTER_USE_TRACE_FILE: trace,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    timeout: 30000,
  });
  const value = object(JSON.parse(response.stdout));
  const counters = object(value.stats);
  const micros = Number(value.emitP95Micros);
  const accounted =
    Number(counters.droppedEvents) + Number(counters.writtenEvents) === 80001;
  const bounded =
    Number(counters.queueHighWater) <= Number(counters.queueCapacity);
  const valid =
    probe.sharedSourcesMatch &&
    value.flushed === true &&
    accounted &&
    bounded &&
    Number.isFinite(micros) &&
    micros >= 0;
  gates.push({
    name: "telemetry_producer",
    status: valid && micros < protocol.telemetryP95Micros ? "passed" : "failed",
    requirement: "Actual shared producer p95 strictly <250us",
    actual: {
      emitP95Micros: micros,
      sourceMatch: probe.sharedSourcesMatch,
      declaredSourceCommit: probe.declaredSourceCommit,
      probeSha256: probe.sha256,
      flushed: value.flushed,
      counters,
      accounted,
      bounded,
    },
  });
  return { gates, ownership, probe: value };
}
export async function renderingEvidence(
  directory: string,
  proof: Prepared | undefined,
  threadEvidence: unknown[],
) {
  if (!proof?.gpui)
    return {
      gate: {
        name: "idle_display_link",
        status: "blocked",
        requirement: "No unrequested GPUI display-link work",
        detail: "Build-bound app and pinned GPUI source evidence is missing",
      } as Gate,
    };
  const appFiles = proof.sourceFiles.filter(
    (file) =>
      file.path.startsWith("source/crates/mcu-app/src/") &&
      file.path.endsWith(".rs"),
  );
  const opened: string[] = [];
  for (const file of appFiles) {
    const text = await readFile(resolve(directory, file.path), "utf8");
    if (/\bopen_window\s*\(/.test(text)) opened.push(file.path);
  }
  const platform = await readFile(
      resolve(directory, "gpui/src/platform/mac/platform.rs"),
      "utf8",
    ),
    window = await readFile(
      resolve(directory, "gpui/src/platform/mac/window.rs"),
      "utf8",
    );
  const noRenderingWindow = appFiles.length > 0 && opened.length === 0;
  const constructorOwnedByWindow =
    proof.gpui.checksum ===
      "979b45cfa6ec723b6f42330915a1b3769b930d02b2d505f9697f8ca602bee707" &&
    !/DisplayLink::new|CVDisplayLinkCreate/.test(platform) &&
    (platform.match(/MacWindow::open\(/g) ?? []).length === 1 &&
    platform.includes("    fn open_window(") &&
    window.includes("fn start_display_link(") &&
    window.includes("DisplayLink::new(");
  const evidence = {
    candidateSourceCommit: proof.candidateSourceCommit,
    gpuiVersion: proof.gpui.version,
    gpuiPackageChecksum: proof.gpui.checksum,
    appSourceFiles: appFiles,
    openWindowCallSites: opened,
    constructorOwnedByWindow,
    threadEvidence,
    interpretation:
      "GPUI dispatches Application only; product windows/overlays are AppKit. No app-owned GPUI window/link is constructed. This is a source-bound architecture fact, not an invented frame/park counter.",
  };
  return {
    gate: {
      name: "idle_display_link",
      status:
        noRenderingWindow && constructorOwnedByWindow ? "passed" : "blocked",
      requirement: "No unrequested GPUI display-link work",
      actual: evidence,
      detail:
        noRenderingWindow && constructorOwnedByWindow
          ? "No GPUI rendering window/link exists to park; actual CPU/wakeup gates remain required"
          : "A GPUI constructor/rendering path needs actual frame/link instrumentation",
    } as Gate,
  };
}
