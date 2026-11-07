// Process-boundary helpers for the VM-only startup/install admission suite.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";

export type Row = Record<string, unknown>;
export type StartupCase = {
  name: string;
  app: string;
  executable: string;
  lock: string;
  directory: string;
  socket: string;
  receipt: string;
  release: string;
  env: NodeJS.ProcessEnv;
};
export type StartupRun = {
  value: {
    controller: ReturnType<typeof fixtureController>;
    test: StartupCase;
    resumed: boolean;
  };
  spawned: Row;
  stderrPath: string;
  resume(): void;
};
export type Status = {
  pid: number;
  buildId: string;
  instanceId: string;
  ready: boolean;
  presentationReady: boolean;
  readinessMode: "operator_presentation" | "engine_only";
  busy: boolean;
  accepted: boolean;
  stopping: boolean;
  activeSessions: number;
  activeRequests: number;
};
export type Reply<T = Row> = {
  ok: boolean;
  data?: { method: string; data: T };
  error?: { code: string; message: string };
};
export async function runCli(
  executable: string,
  env: NodeJS.ProcessEnv,
  args: string[],
) {
  const child = Bun.spawn([executable, ...args, "--json"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(exit, 0, `${args.join(" ")}: ${stdout} ${stderr}`);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  return { args, exit, result, stderr };
}
export async function eventually<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
  timeout = 20_000,
) {
  const started = Date.now();
  let value = await read();
  while (!accept(value) && Date.now() - started < timeout) {
    await Bun.sleep(25);
    value = await read();
  }
  assert(accept(value), `${label}: ${JSON.stringify(value)}`);
  return value;
}
export function engine<T = Row>(
  socket: string,
  request: Row,
  session = "startup-install-e2e",
): Promise<Reply<T>> {
  return new Promise((done, reject) => {
    const connection = createConnection(socket);
    let text = "";
    connection.setTimeout(15_000, () =>
      connection.destroy(new Error("bounded startup engine call timed out")),
    );
    connection.on("error", reject);
    connection.on("connect", () =>
      connection.write(
        `${JSON.stringify({ op: "call", id: randomUUID(), trace: { traceId: randomUUID(), spanId: randomUUID() }, timeout_ms: 12000, session_id: session, input_wait_ms: 0, request })}\n`,
      ),
    );
    connection.on("data", (chunk) => {
      text += chunk;
      if (text.length > 65536) {
        connection.destroy(new Error("startup response exceeded bound"));
        return;
      }
      const newline = text.indexOf("\n");
      if (newline >= 0) {
        connection.end();
        try {
          done(JSON.parse(text.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
      }
    });
    connection.on("end", () => {
      if (!text.includes("\n")) reject(new Error("engine ended before reply"));
    });
  });
}
export async function status(socket: string): Promise<Status> {
  const reply = await engine<Status>(socket, {
    method: "lifecycle",
    action: "status",
  });
  assert(reply.ok, JSON.stringify(reply.error));
  assert(reply.data?.data);
  return reply.data.data;
}
export async function ready(socket: string, normalApp: boolean) {
  const value = await eventually(
    async () => {
      if (!existsSync(socket)) return undefined;
      try {
        return await status(socket);
      } catch {
        return undefined;
      }
    },
    (value) => Boolean(value?.ready && !value.busy),
    "real app engine readiness",
  );
  assert(value);
  assert.equal(value.presentationReady, normalApp);
  assert.equal(
    value.readinessMode,
    normalApp ? "operator_presentation" : "engine_only",
  );
  return value;
}
export async function stop(socket: string) {
  if (!existsSync(socket)) return;
  const before = await ready(
    socket,
    (await status(socket)).readinessMode === "operator_presentation",
  );
  const reply = await engine<Status>(socket, {
    method: "lifecycle",
    action: "shutdown_if_idle",
    expectedInstanceId: before.instanceId,
  });
  assert(reply.ok && reply.data?.data.accepted, JSON.stringify(reply));
  await eventually(
    async () => !existsSync(socket),
    Boolean,
    "owned engine shutdown removes socket",
  );
  await eventually(
    async () => {
      try {
        process.kill(before.pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        throw error;
      }
    },
    Boolean,
    "accepted engine owner exits without a forced signal",
  );
}
export function fixtureCall(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  return JSON.parse(
    execFileSync(binary, args, {
      env,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 65536,
    }),
  ) as Row;
}
export function fixtureController(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  const child = spawn(binary, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const rows: Row[] = [];
  let buffer = "";
  let stderr = "";
  let fault: Error | undefined;
  let closed = false;
  child.on("error", (error) => {
    fault = error;
  });
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-8000);
  });
  child.stdin.on("error", (error) => {
    fault = error;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 65536) {
      fault = new Error("fixture response exceeded bound");
      return;
    }
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        rows.push(JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        fault = error as Error;
      }
      buffer = buffer.slice(newline + 1);
    }
  });
  child.on("close", (code) => {
    closed = true;
    if (code !== 0) fault = new Error(`fixture exited ${code}: ${stderr}`);
  });
  const phase = async (name: string, timeout = 35_000) => {
    const row = await eventually(
      async () => {
        if (fault) throw fault;
        const result = rows.find((row) => row.phase === name);
        assert(result || !closed, `fixture closed before ${name}: ${stderr}`);
        return result;
      },
      Boolean,
      `fixture ${name}`,
      timeout,
    );
    assert(row);
    return row;
  };
  return {
    rows,
    phase,
    command(value: string) {
      child.stdin.write(`${value}\n`);
    },
    async finish() {
      await eventually(
        async () => closed,
        Boolean,
        "fixture process reaped",
        35_000,
      );
      if (fault) throw fault;
      assert.equal(buffer.trim(), "");
      return { rows, stderr, exitCode: child.exitCode };
    },
  };
}

/** A process killed for its signature leaves no stderr; only the kernel says why. */
export function kernelSignatureLog() {
  return (
    spawnSync(
      "/usr/bin/log",
      [
        "show",
        "--last",
        "2m",
        "--style",
        "compact",
        "--predicate",
        'process == "kernel" AND eventMessage CONTAINS[c] "code signature"',
      ],
      { encoding: "utf8" },
    ).stdout?.slice(-1500) ?? ""
  );
}
