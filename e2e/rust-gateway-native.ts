// Called only by the app-hosted native VM suite. Node paths are deliberately unusable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { resultText } from "./rust-js-connection.js";
import { gatewayDir } from "./socket-dir.js";

export async function verifyRustGateway(
  root: string,
  engineSocket: string,
  evidencePath: string,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const binary = resolve(root, "dist/mcu-gateway");
  const directory = gatewayDir("rust-runtime");
  const env: Record<string, string> = {
    ...processEnv(),
    // js is parked: the default profile no longer publishes it.
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_GATEWAY_DIR: directory,
    MACOS_COMPUTER_USE_GATEWAY_RUNTIME: "rust",
    MACOS_COMPUTER_USE_RUST_SERVER: resolve(root, "dist/mcu-server"),
    MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
    MACOS_COMPUTER_USE_NODE_PATH: "/does-not-exist/node",
    MACOS_COMPUTER_USE_LEGACY_SERVER: "/does-not-exist/server.js",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  };
  delete env.MACOS_COMPUTER_USE_TRACE_FILE;
  const records: unknown[] = [];
  async function call(name: string, args: Record<string, unknown> = {}) {
    const client = new Client({
      name: "rust-native-gateway-e2e",
      version: "1",
    });
    const transport = new StdioClientTransport({
      command: binary,
      env,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    try {
      await client.connect(transport);
      const result = await client.callTool(
        { name, arguments: args },
        { timeout: 30000 },
      );
      assert.notEqual(result.isError, true, resultText(result));
      records.push({ name, result });
      return result;
    } catch (error) {
      records.push({ name, error: String(error), stderr });
      throw error;
    } finally {
      await client.close().catch(() => {});
    }
  }
  let started = false;
  let failure: unknown;
  try {
    const first = JSON.parse(resultText(await call("session_open")));
    started = true;
    const second = JSON.parse(resultText(await call("session_open")));
    assert.equal(first.daemonPid, second.daemonPid);
    assert.notEqual(first.serverPid, second.serverPid);
    for (const opened of [first, second]) {
      const command = execFileSync(
        "ps",
        ["-p", String(opened.serverPid), "-o", "command="],
        { encoding: "utf8" },
      );
      assert(command.includes(resolve(root, "dist/mcu-server")), command);
      assert.doesNotMatch(command, /\bnode\b/);
    }
    await call("js", {
      session_id: first.session_id,
      code: "var retained=41;",
    });
    await call("js", {
      session_id: second.session_id,
      code: "var retained=7;",
    });
    assert.equal(
      resultText(
        await call("js", {
          session_id: first.session_id,
          code: "++retained",
        }),
      ),
      "42",
    );
    assert.equal(
      resultText(
        await call("js", {
          session_id: second.session_id,
          code: "retained",
        }),
      ),
      "7",
    );
    const status = JSON.parse(
      execFileSync(binary, ["--status"], { env, encoding: "utf8" }),
    );
    assert.equal(status.sessionRuntime, "rust");
    assert.match(status.runtimeIdentity, /^rust-/);
    assert.equal(status.sessions, 2);
    // The Rust-only build ships no dist/server.js (only build-legacy.ts makes one). The legacy
    // runtime's identity needs a regular file to name; the refusal comes before anything runs it.
    const standIn = resolve(dirname(evidencePath), "legacy-server-stand-in.js");
    await writeFile(standIn, "process.exit(97);\n", { mode: 0o600 });
    const mismatches = [
      {
        MACOS_COMPUTER_USE_GATEWAY_RUNTIME: "legacy",
        MACOS_COMPUTER_USE_LEGACY_SERVER: standIn,
      },
      // Same backend and build, another engine socket (docs/features/rust-session-runtime.md).
      { MACOS_COMPUTER_USE_ENGINE_SOCKET: `${engineSocket}.other` },
    ];
    for (const override of mismatches) {
      const mismatch = Bun.spawnSync([binary], {
        env: { ...env, ...override },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10000,
      });
      records.push({
        mismatch: Object.keys(override),
        exitCode: mismatch.exitCode,
        stderr: mismatch.stderr.toString(),
      });
      assert.notEqual(mismatch.exitCode, 0);
      assert.match(mismatch.stderr.toString(), /runtime identity mismatch/);
    }
    const preserved = JSON.parse(
      execFileSync(binary, ["--status"], { env, encoding: "utf8" }),
    );
    assert.equal(preserved.pid, status.pid);
    assert.equal(preserved.sessions, 2);
    assert.equal(
      resultText(
        await call("js", {
          session_id: first.session_id,
          code: "retained",
        }),
      ),
      "42",
    );
    await call("session_close", { session_id: first.session_id });
    assert.equal(
      resultText(
        await call("js", {
          session_id: second.session_id,
          code: "++retained",
        }),
      ),
      "8",
    );
    await call("session_close", { session_id: second.session_id });
    records.push({
      scenario: "Rust sessions, reconnect, isolation and mismatch refusal",
      status,
      preserved,
    });
  } catch (error) {
    failure = error;
  } finally {
    // The directory is unique to this E2E; cleanup never targets an installed gateway.
    try {
      const running =
        Bun.spawnSync([binary, "--status"], {
          env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5000,
        }).exitCode === 0;
      if (running) execFileSync(binary, ["--stop"], { env, timeout: 10000 });
      await eventually(
        async () =>
          Bun.spawnSync([binary, "--status"], {
            env,
            stdout: "pipe",
            stderr: "pipe",
            timeout: 5000,
          }).exitCode !== 0,
        Boolean,
        "Rust gateway stopped",
      );
      if (started) {
        const trace = await readFile(
          resolve(directory, "daemon-events.jsonl"),
          "utf8",
        );
        assert.match(trace, /gateway_daemon_ready/);
        assert.doesNotMatch(trace, /compatibility_fallback/);
      }
    } catch (error) {
      failure ??= error;
    }
    await writeFile(
      evidencePath,
      JSON.stringify(
        {
          ok: failure === undefined,
          failure: failure ? String(failure) : undefined,
          records,
        },
        null,
        2,
      ),
    );
  }
  if (failure) throw failure;
  return records;
}
