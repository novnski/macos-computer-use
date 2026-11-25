import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { publicationFaultProxy } from "./rust-publication-fault-proxy.js";
import { eventually, type setup } from "./rust-system-lifecycle-helpers.js";
import { socketPath } from "./socket-dir.js";

export type Artifact = {
  artifactId: string;
  engineInstanceId: string;
  sha256: string;
  mimeType: string;
  byteLength: number;
  pixelWidth: number;
  pixelHeight: number;
  captureId: string;
  privacyRevision: string;
};
export type Lease = {
  token: string;
  path: string;
  artifact: Artifact;
};
export type WireReply<T> = {
  id: string;
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; outcome?: string };
};
export const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// A request is sent once. A timeout or lost reply is an error, never a retry.
export function wire<T>(
  socketPath: string,
  message: Record<string, unknown>,
): Promise<WireReply<T>> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let response = Buffer.alloc(0);
    let settled = false;
    const finish = (failure?: Error, reply?: WireReply<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (failure) reject(failure);
      else if (reply) resolve(reply);
      else reject(new Error("artifact wire returned no reply"));
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error("artifact wire reply timed out; request not replayed"),
        ),
      20_000,
    );
    socket.on("error", (error) => finish(error));
    socket.on("close", () => {
      if (!settled) finish(new Error("artifact wire closed before reply"));
    });
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ ...message, id })}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > 32 * 1024 * 1024) {
        finish(
          new Error("artifact reply exceeds the existing engine frame cap"),
        );
        return;
      }
      const newline = response.indexOf(10);
      if (newline < 0) return;
      try {
        const reply = JSON.parse(
          response.subarray(0, newline).toString(),
        ) as WireReply<T>;
        assert.equal(reply.id, id);
        finish(undefined, reply);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

export function engineCall<T>(
  socket: string,
  session: string,
  request: Record<string, unknown>,
  artifacts = true,
) {
  return wire<{ method: string; data: T }>(socket, {
    op: "call",
    trace: { traceId: randomUUID(), spanId: randomUUID() },
    session_id: session,
    timeout_ms: 15_000,
    ...(artifacts ? { capture_artifact_v1: true } : {}),
    request,
  });
}

type AdapterReport = {
  artifact: Artifact;
  inline: { data: string; mimeType: string };
  file: {
    path: string;
    bytes: number;
    mimeType: string;
    expiresInSeconds: number;
  };
  witnesses: {
    receiptReplayRefused: boolean;
    bareFileRefused: boolean;
    shiftedSourceRefused: boolean;
    modifiedFileRefused: boolean;
  };
  fileGrowth: { readBytes: number; limit: number; rejected: boolean };
  outputLifecycle: {
    twoImageOrdinalsPreserved: boolean;
    failedFirstCopyRemoved: boolean;
    receiptCapCopyRemoved: boolean;
    substitutedFilePreserved: boolean;
    latePrivateCopyRemoved: boolean;
    completedPublicFileRetained: boolean;
  };
  captures: number;
  conversions: { internalBase64Encode: number; internalBase64Decode: number };
};

export async function adapterCheck<T>(
  binary: string,
  socket: string,
  app: string,
  format: "png" | "jpeg",
  directory: string,
  inspect: (report: AdapterReport) => Promise<T>,
) {
  mkdirSync(directory, { recursive: true });
  const mutationHelper = resolve(directory, "capture-file-mutation");
  execFileSync(
    "xcrun",
    ["swiftc", "e2e/CaptureFileMutation.swift", "-o", mutationHelper],
    { cwd: resolve(import.meta.dir, ".."), stdio: "inherit" },
  );
  return new Promise<{ report: AdapterReport; inspection: T }>(
    (resolve, reject) => {
      const child = spawn(binary, ["--capture-artifact-adapter-check"], {
        env: {
          ...processEnv(),
          MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
          MACOS_COMPUTER_USE_GATEWAY_DIR: directory,
          MACOS_COMPUTER_USE_ADAPTER_MUTATION_HELPER: mutationHelper,
          MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
          MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = Buffer.alloc(0);
      let stderr = "";
      let finished = false;
      let report: AdapterReport | undefined;
      let completed: { report: AdapterReport; inspection: T } | undefined;
      let failure: Error | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const fail = (error: unknown) => {
        if (finished || failure !== undefined) return;
        failure = error instanceof Error ? error : new Error(String(error));
        clearTimeout(timer);
        // EOF makes the private adapter drop its output shape. Terminate only if it stalls.
        if (!child.stdin.writableEnded && !child.stdin.destroyed)
          child.stdin.end();
        killTimer = setTimeout(() => child.kill("SIGTERM"), 2_000);
      };
      let timer = setTimeout(
        () => fail(new Error("adapter report timed out")),
        30_000,
      );
      child.once("error", fail);
      child.stdin.on("error", fail);
      child.stdout.on("data", (chunk: Buffer) => {
        if (finished || failure !== undefined) return;
        if (report)
          return fail(new Error("adapter wrote more than one report"));
        if (stdout.length + chunk.length > 32 * 1024 * 1024)
          return fail(new Error("adapter evidence exceeded cap"));
        stdout = Buffer.concat([stdout, chunk]);
        const newline = stdout.indexOf(10);
        if (newline < 0) return;
        if (newline !== stdout.length - 1)
          return fail(new Error("adapter report must be one line"));
        let received: AdapterReport;
        try {
          received = JSON.parse(
            stdout.subarray(0, newline).toString(),
          ) as AdapterReport;
          assert.equal(typeof received.file.path, "string");
        } catch (error) {
          return fail(error);
        }
        report = received;
        clearTimeout(timer);
        timer = setTimeout(
          () => fail(new Error("adapter file inspection or exit timed out")),
          10_000,
        );
        void inspect(received).then((inspection) => {
          if (finished || failure !== undefined) return;
          completed = { report: received, inspection };
          child.stdin.end("read\n");
        }, fail);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + String(chunk)).slice(-2000);
      });
      child.once("close", (code) => {
        finished = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (failure !== undefined) reject(failure);
        else if (code !== 0)
          reject(new Error(stderr || "adapter exited with code " + code));
        else if (!completed)
          reject(
            new Error("adapter exited before the public file was inspected"),
          );
        else resolve(completed);
      });
      child.stdin.write(JSON.stringify({ app, format }) + "\n");
    },
  );
}

export async function assertPostActionImageFailure(
  lab: Awaited<ReturnType<typeof setup>>,
  app: string,
) {
  const proxy = await publicationFaultProxy(
    socketPath("capture-artifact-output.sock"),
    lab.socket,
  );
  const client = new Client({ name: "capture-artifact-output", version: "1" });
  const transport = new StdioClientTransport({
    command: resolve(lab.root, "dist/mcu-server"),
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath(
        "capture-artifact-output.sock",
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    },
    stderr: "pipe",
  });
  type Envelope = {
    ok: boolean;
    data?: {
      observationId: string;
      dispatched: boolean;
      elements: { role: string; title: string; elementId: string }[];
      observationPublication?: { status: string; replay: boolean };
    };
  };
  const decode = (result: Awaited<ReturnType<Client["callTool"]>>): Envelope =>
    (result.structuredContent ??
      JSON.parse(
        result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .find((text) => text.trim().startsWith("{")) ?? "null",
      )) as Envelope;
  const clicks = async () => {
    const fixture = await lab.readFixture();
    assert.ok("compatibilityClicks" in fixture);
    assert.equal(typeof fixture.compatibilityClicks, "number");
    return Number(fixture.compatibilityClicks);
  };
  try {
    await client.connect(transport);
    const before = await clicks();
    const observed = decode(
      await client.callTool({
        name: "macos_observe",
        arguments: { app, limit: 500, max_depth: 24, format: "json" },
      }),
    );
    assert.equal(observed.ok, true);
    assert.ok(observed.data);
    const button = observed.data.elements.find(
      (element) =>
        element.role === "AXButton" &&
        element.title === "Compatibility Increment",
    );
    assert.ok(button?.elementId);
    proxy.fail("action_contract", "corrupt-screenshot", 1);
    const result = await client.callTool({
      name: "macos_click",
      arguments: {
        app,
        observationId: observed.data.observationId,
        elementId: button.elementId,
        includeScreenshot: true,
      },
    });
    proxy.clear();
    const envelope = decode(result);
    assert.equal(envelope.data?.dispatched, true);
    assert.equal(envelope.data?.observationPublication?.status, "unconfirmed");
    assert.equal(envelope.data?.observationPublication?.replay, false);
    await eventually(
      clicks,
      (value) => value === before + 1,
      "one action effect despite image failure",
    );
    await Bun.sleep(300);
    assert.equal(await clicks(), before + 1);
    assert.equal(
      proxy.seen.filter((entry) => entry.method === "action_contract").length,
      1,
    );
    return {
      before,
      after: await clicks(),
      dispatched: true,
      actionRequests: 1,
    };
  } finally {
    try {
      await client.close();
    } finally {
      await proxy.close();
    }
  }
}

export async function assertCaptureFileIdentity(
  path: string,
  canAcquire: () => Promise<boolean>,
) {
  const backup = resolve(dirname(path), `${randomUUID()}.capture`);
  await rename(path, backup);
  try {
    await symlink(backup, path);
    assert.equal(await canAcquire(), false);
    await unlink(path);
    await writeFile(path, await readFile(backup), { mode: 0o600 });
    assert.equal(await canAcquire(), false);
  } finally {
    await unlink(path).catch(() => {});
    await rename(backup, path);
  }
}
