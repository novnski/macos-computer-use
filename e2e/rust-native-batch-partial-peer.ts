// Real VM socketpair pressure: an unsupported kernel geometry is explicitly unverified.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { eventually } from "./rust-startup-install-wire.js";

type Raw = {
  method?: string;
  params?: {
    name?: string;
    _meta?: { progressToken?: string | number };
    progressToken?: string | number;
  };
};
type Ready = {
  supported: boolean;
  requestedSendBuffer?: number;
  sndbuf?: number;
  lowat?: number;
  filledBytes?: number;
  freedBytes?: number;
  reason?: string;
};
type Proof = {
  exitStatus: number;
  exitReason: string;
  filledBytes: number;
  freedBytes: number;
  requestedSendBuffer: number;
  sndbuf: number;
  suffixBytes: number;
  progressPrefix: boolean;
  progressPrefixBytes: number;
  progressTerminated: boolean;
};

export async function partialProgressSocket(input: {
  root: string;
  artifact: string;
  proxyPath: string;
  prepare: (client: Client) => Promise<Record<string, unknown>>;
  readState: () => Promise<{ count: number }>;
  observe: () => Promise<unknown>;
}) {
  const launcher = resolve(input.artifact, "partial-peer");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "e2e/NativeBatchPartialPeer.swift",
      "-o",
      launcher,
    ],
    { cwd: input.root, stdio: "pipe" },
  );
  const arm = resolve(input.artifact, "partial-arm"),
    ready = resolve(input.artifact, "partial-ready.json"),
    release = resolve(input.artifact, "partial-release"),
    evidence = resolve(input.artifact, "partial-peer.json"),
    trace = resolve(input.artifact, "partial-mcp-trace.jsonl");
  const client = new Client({
    name: "native-batch-partial-socket",
    version: "1",
  });
  const transport = new StdioClientTransport({
    command: launcher,
    args: [
      resolve(input.root, "dist/mcu-server"),
      arm,
      ready,
      release,
      evidence,
    ],
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: input.proxyPath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_TRACE_FILE: trace,
    },
    stderr: "pipe",
  });
  let pending: Promise<unknown> | undefined;
  try {
    await client.connect(transport);
    const args = await input.prepare(client);
    // Exactly 256 UTF-8 bytes stay within the product token limit. JSON must escape
    // each NUL as six bytes, increasing real frame size without inventing output.
    const token = "\u0000".repeat(256);
    const encoding = {
      tokenUtf8Bytes: Buffer.byteLength(token, "utf8"),
      tokenJsonBytes: Buffer.byteLength(JSON.stringify(token), "utf8"),
    };
    assert.equal(encoding.tokenUtf8Bytes, 256);
    assert.equal(encoding.tokenJsonBytes, 1538); // Includes the two JSON quotes.
    await writeFile(
      resolve(input.artifact, "partial-token-encoding.json"),
      JSON.stringify(encoding, null, 2),
    );
    const send = transport.send.bind(transport),
      onmessage = transport.onmessage;
    transport.send = async (message) => {
      const wire = message as unknown as Raw;
      if (wire.method === "tools/call" && wire.params?.name === "macos_batch") {
        assert(wire.params._meta);
        wire.params._meta.progressToken = token;
      }
      await send(message);
    };
    transport.onmessage = (message) => {
      const wire = message as unknown as Raw;
      if (
        wire.method === "notifications/progress" &&
        wire.params?.progressToken === token
      )
        return;
      onmessage?.(message);
    };
    await writeFile(arm, "arm\n");
    const setup = await eventually(
      async () => {
        try {
          return JSON.parse(await readFile(ready, "utf8")) as Ready;
        } catch {
          return undefined;
        }
      },
      Boolean,
      "socketpair pressure setup",
    );
    assert(setup);
    if (!setup.supported) {
      await writeFile(release, "release\n");
      return {
        name: "real-partial-progress-socket",
        status: "unverified",
        reason: "kernel socket buffer/low-water setup unavailable",
        encoding,
        setup,
      };
    }
    pending = client
      .callTool(
        { name: "macos_batch", arguments: args },
        { timeout: 20000, onprogress: () => {} },
      )
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error: String(error) }),
      );
    const state = await eventually(
      async () => ({
        fixture: await input.readState(),
        evidence: existsSync(evidence),
      }),
      (value) => value.evidence || value.fixture.count >= 2,
      "partial abort or completed unverified batch",
      15000,
    );
    if (!state.evidence || state.fixture.count !== 1) {
      await writeFile(release, "release\n");
      const outcome = await pending;
      return {
        name: "real-partial-progress-socket",
        status: "unverified",
        reason: "kernel did not force a partial frame before batch completion",
        encoding,
        setup,
        outcome,
        fixture: state.fixture,
      };
    }
    const proof = JSON.parse(await readFile(evidence, "utf8")) as Proof;
    const outcome = await pending;
    if (
      !proof.progressPrefix ||
      !(proof.progressPrefixBytes > 0) ||
      proof.progressTerminated ||
      proof.exitStatus === 0
    ) {
      return {
        name: "real-partial-progress-socket",
        status: "unverified",
        reason:
          "no independently observed partial progress frame and aborted child",
        encoding,
        setup,
        proof,
        outcome,
      };
    }
    assert(
      typeof outcome === "object" && outcome !== null && "error" in outcome,
      "client saw connection loss, not a terminal success",
    );
    const events = (await readFile(trace, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string });
    assert(
      events.some((event) => event.event === "mcp_progress_partial_started"),
      "product recorded an accepted progress prefix",
    );
    assert(
      events.some((event) => event.event === "mcp_progress_partial_aborted"),
      "product recorded bounded partial-output abort",
    );
    await Bun.sleep(5500);
    const final = await input.readState();
    assert.equal(
      final.count,
      1,
      "partial progress output did not trigger later input or replay",
    );
    assert(
      await input.observe(),
      "another session explicitly observes after uncertainty",
    );
    return {
      name: "real-partial-progress-socket",
      status: "passed",
      encoding,
      setup,
      proof,
      outcome,
      trace,
      fixture: final,
    };
  } finally {
    await writeFile(release, "release\n").catch(() => {});
    await client.close().catch(() => {});
    if (pending) await pending.catch(() => {});
  }
}
