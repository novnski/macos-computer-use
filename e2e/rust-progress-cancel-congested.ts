// VM-only real MCP cancellation while a paused peer and unrelated replies congest output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { processEnv } from "./rust-action-settle-helpers.js";
import { ValvedStdio } from "./rust-mcp-output-valve.js";
import { eventually } from "./rust-startup-install-wire.js";

type Trace = { event?: string; traceId?: string; monotonicMicros?: number };
type Rpc = {
  id?: string | number;
  method?: string;
  params?: { name?: string; progressToken?: string | number; message?: string };
};

export async function cancelWhileOutputBlocked(input: {
  proxyPath: string;
  root: string;
  artifact: string;
  app: string;
  observe: (client: Client) => Promise<{
    observation: { observationId: string };
    button: { elementId: string };
  }>;
  readState: () => Promise<{ count: number }>;
}) {
  const trace = resolve(input.artifact, "cancel-congested-mcp-trace.jsonl");
  const client = new Client({
    name: "native-batch-cancel-congested",
    version: "1",
  });
  const transport = new ValvedStdio(resolve(input.root, "dist/mcu-server"), {
    ...processEnv(),
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    // js is parked: the default profile no longer publishes it.
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: input.proxyPath,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_TRACE_FILE: trace,
  });
  const controller = new AbortController();
  const events = async () =>
    (await readFile(trace, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Trace];
        } catch {
          return [];
        }
      });
  let requestId: string | number | undefined,
    settledFillers = 0,
    exited = false,
    cancelled = false;
  const notes: { message?: string; afterAbort: boolean }[] = [];
  try {
    await client.connect(transport);
    const before = await input.observe(client);
    const args = {
      app: input.app,
      observationId: before.observation.observationId,
      steps: [
        { type: "click", elementId: before.button.elementId },
        { type: "wait", ms: 8000 },
        { type: "click", elementId: before.button.elementId },
      ],
    };
    const child = transport.child;
    assert(child?.pid, "the MCP child and its output valve are test-owned");
    const command = execFileSync(
      "/bin/ps",
      ["-p", String(child.pid), "-o", "command="],
      { encoding: "utf8" },
    ).trim();
    assert(
      command.startsWith(resolve(input.root, "dist/mcu-server")),
      "only the exact test-owned MCP child is controlled",
    );
    child.once("exit", () => {
      exited = true;
    });
    const send = transport.send.bind(transport),
      onmessage = transport.onmessage;
    transport.send = async (message) => {
      const wire = message as unknown as Rpc;
      if (wire.method === "tools/call" && wire.params?.name === "macos_batch")
        requestId = wire.id;
      await send(message);
    };
    transport.onmessage = (message) => {
      const wire = message as unknown as Rpc;
      if (
        wire.method === "notifications/progress" &&
        wire.params &&
        requestId !== undefined &&
        wire.params.progressToken === requestId
      ) {
        notes.push({ message: wire.params.message, afterAbort: cancelled });
        if (cancelled) return; // SDK has retired its callback; retain raw wire evidence instead.
      }
      onmessage?.(message);
    };
    transport.pauseOutput();
    const fillers = Array.from({ length: 16 }, () =>
      client
        .callTool(
          {
            name: "js",
            arguments: {
              code: "nodeRepl.write('x'.repeat(16000));",
            },
          },
          { timeout: 25000 },
        )
        .then(
          (result) => {
            settledFillers++;
            return result;
          },
          () => {
            settledFillers++;
            return undefined;
          },
        ),
    );
    const batch = client
      .callTool(
        { name: "macos_batch", arguments: args },
        {
          timeout: 25000,
          signal: controller.signal,
          onprogress: () => {},
        },
      )
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error: String(error) }),
      );
    const blocked = await eventually(
      async () => ({
        fixture: await input.readState(),
        events: await events(),
      }),
      (value) =>
        value.fixture.count === 1 &&
        value.events.some(
          (event) => event.event === "mcp_progress_output_suppressed",
        ),
      "real first click and optional progress suppressed while output is paused",
      5500,
    );
    assert(requestId !== undefined, "captured the actual batch request ID");
    assert(
      transport.outputPaused && settledFillers < fillers.length && !exited,
      "output remains paused with unrelated replies pending and the child alive",
    );
    const cancelledAt = Date.now();
    cancelled = true;
    controller.abort();
    const result = await batch;
    assert("error" in result, "the SDK saw cancellation");
    const observed = await eventually(
      events,
      (value) =>
        value.some((event) => event.event === "mcp_progress_cancel_observed"),
      "server observed cancellation before output resumed",
      4000,
    );
    assert(transport.outputPaused && !exited);
    const observedIndex = observed.findIndex(
      (event) => event.event === "mcp_progress_cancel_observed",
    );
    assert(
      !observed
        .slice(observedIndex + 1)
        .some((event) => event.event === "mcp_progress_frame_started"),
    );
    assert.equal(
      (await input.readState()).count,
      1,
      "the second click has not executed at cancellation",
    );
    const bufferedBytes = transport.heldBytes;
    transport.resumeOutput();
    const fillerResults = await Promise.all(fillers);
    assert(
      fillerResults.some((value) => value && value.isError !== true),
      "unrelated real replies survive cancellation and congestion",
    );
    await Bun.sleep(9000); // Past the original 8 s wait: a later click or replay would be visible.
    const fixture = await input.readState();
    assert.equal(
      fixture.count,
      1,
      "cancelled batch did not send its second click or replay input",
    );
    await input.observe(client); // A fresh real observation proves this MCP session remains usable.
    await client.close();
    const exit = await transport.waitForExit(12000);
    assert.equal(exit.code, 0, "the owned MCP session exits cleanly");
    assert.equal(exit.signal, null);
    const finalEvents = await events();
    const index = finalEvents.findIndex(
      (event) => event.event === "mcp_progress_cancel_observed",
    );
    assert(index >= 0);
    assert(
      !finalEvents
        .slice(index + 1)
        .some((event) => event.event === "mcp_progress_frame_started"),
      "no progress frame began after server-observed cancellation",
    );
    assert(
      !finalEvents.some((event) =>
        [
          "mcp_progress_output_aborted",
          "mcp_progress_partial_aborted",
        ].includes(event.event ?? ""),
      ),
      "unstarted congestion and cancellation did not abort output",
    );
    return {
      name: "cancel-while-output-blocked-preserves-session",
      trace,
      requestId,
      cancelledAt,
      bufferedBytes,
      initiallySuppressed: blocked.events.filter(
        (event) => event.event === "mcp_progress_output_suppressed",
      ).length,
      settledFillers,
      fillerSuccesses: fillerResults.filter(
        (value) => value && value.isError !== true,
      ).length,
      events: finalEvents.filter((event) =>
        event.event?.startsWith("mcp_progress_"),
      ),
      notes,
      result,
      exit,
      fixture,
    };
  } finally {
    controller.abort();
    transport.resumeOutput();
    await client.close().catch(() => {});
  }
}
