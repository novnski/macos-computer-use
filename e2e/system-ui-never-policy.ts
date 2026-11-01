// Independent production-MCP refusal proof. Runs only in the guarded VM suite.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  productExecutable,
  productLaunch,
} from "../scripts/product-entrypoints.js";
import { frontmostApp } from "./focus-guard.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { socketDir, socketPath } from "./socket-dir.js";
import type { Extra, FixtureState, Structured } from "./system-ui.js";

type Point = { x: number; y: number };
type Policy = { mode?: string; allowedNow?: boolean; persistent?: boolean };
type Exit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
};

export async function proveNeverPolicy(
  root: string,
  artifact: string,
  fixtureId: string,
  fixtureState: () => Promise<FixtureState>,
): Promise<Record<string, unknown>> {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const directory = socketDir(); // The suite owns this realpath directory, mode 0700.
  const controlSocket = socketPath("ui-never.sock");
  const engineSocket = `${controlSocket}.engine`;
  const policyPath = resolve(directory, "ui-never-policy.json");
  const readyPath = resolve(directory, "ui-never-ready");
  const stopPath = resolve(directory, "ui-never-stop");
  const evidence: Record<string, unknown> = { outcome: "failed" };
  const client = new Client({ name: "system-ui-never-policy", version: "1" });
  let host: ChildProcess | undefined;
  let exited: Promise<Exit> | undefined;
  let connected = false;
  let failure: unknown;
  let stderr = "";
  let hostStopped = true;
  let policyCreated = false;
  try {
    await writeFile(policyPath, '{"mode":"never","idleSeconds":30}\n', {
      mode: 0o600,
      flag: "wx",
    });
    policyCreated = true;
    const environment = privateEngineEnvironment(
      root,
      {
        ...process.env,
        MACOS_COMPUTER_USE_SOCKET_PATH: controlSocket,
        MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
        MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(
          directory,
          "ui-never-activity",
        ),
      },
      "engine-host",
    );
    host = spawn(
      productExecutable(root, "macos-computer-use-worker", environment),
      ["--engine-host"],
      { cwd: root, env: environment, stdio: ["ignore", "ignore", "pipe"] },
    );
    hostStopped = false;
    host.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    exited = new Promise<Exit>((done) => {
      host?.once("exit", (code, signal) => done({ code, signal }));
      host?.once("error", (error) =>
        done({ code: null, signal: null, error: String(error) }),
      );
    });
    const deadline = Date.now() + 10_000;
    while (!(existsSync(readyPath) && existsSync(engineSocket))) {
      assert.equal(host.exitCode, null, `Never engine exited: ${stderr}`);
      if (Date.now() >= deadline)
        throw new Error("Never engine readiness timed out");
      await Bun.sleep(25);
    }
    await client.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", environment),
        stderr: "pipe",
      }),
    );
    connected = true;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool(
        { name, arguments: args },
        { timeout: 30_000 },
      );
      const output = result.structuredContent as Structured | undefined;
      assert.ok(output, `${name} omitted structured content`);
      return { result, output, data: output.data ?? {} };
    };
    const feedback = await call("macos_feedback");
    assert.equal(feedback.output.ok, true);
    const policy = feedback.data.foregroundPolicy as Policy | undefined;
    assert.equal(policy?.mode, "never", JSON.stringify(policy));
    assert.equal(policy?.allowedNow, false, JSON.stringify(policy));
    assert.equal(policy?.persistent, true, JSON.stringify(policy));
    const list = await call("macos_menu_extras", {
      operation: "list",
      app: fixtureId,
    });
    assert.equal(list.output.ok, true, JSON.stringify(list.output));
    const item = (list.data.items as Extra[]).find(
      (row) =>
        row.owner.bundleId === fixtureId &&
        row.description === "DU SysUI Action",
    );
    assert.ok(item, "fresh list omitted the fixture's menu-less status item");
    const before = await fixtureState();
    const frontBefore = frontmostApp();
    const permissionsBefore = await call("macos_permissions");
    const pointerBefore = permissionsBefore.data.hardwarePointer as
      | Point
      | undefined;
    assert.ok(
      pointerBefore &&
        Number.isFinite(pointerBefore.x) &&
        Number.isFinite(pointerBefore.y),
    );
    Object.assign(evidence, {
      policy,
      before,
      frontBefore,
      pointerBefore,
      actionAttempted: true,
    });
    // One request only: an uncertain result is recorded and never replayed.
    const denied = await call("macos_menu_extras", {
      operation: "open",
      listId: list.data.listId,
      itemId: item.itemId,
      action: "AXPress",
      route: "open_menu",
    });
    await Bun.sleep(250); // Allow the fixture's 50 ms state writer to expose late effects.
    const after = await fixtureState();
    const frontAfter = frontmostApp();
    const permissionsAfter = await call("macos_permissions");
    const pointerAfter = permissionsAfter.data.hardwarePointer as
      | Point
      | undefined;
    Object.assign(evidence, {
      policy,
      denial: denied.output,
      before,
      after,
      frontBefore,
      frontAfter,
      pointerBefore,
      pointerAfter,
    });
    assert.equal(denied.output.ok, false, JSON.stringify(denied.output));
    assert.equal(
      denied.output.error?.code,
      "foreground_blocked_by_policy",
      JSON.stringify(denied.output),
    );
    assert.equal(after.buttonPresses, before.buttonPresses);
    assert.equal(after.menuOpens, before.menuOpens);
    assert.equal(after.menuCloses, before.menuCloses);
    assert.equal(after.menuOpen, before.menuOpen);
    assert.deepEqual(after.selections, before.selections);
    assert.equal(after.activations, before.activations);
    assert.equal(after.isActive, before.isActive);
    assert.equal(frontAfter.pid, frontBefore.pid);
    assert.ok(
      pointerAfter &&
        Number.isFinite(pointerAfter.x) &&
        Number.isFinite(pointerAfter.y),
    );
    assert.ok(
      Math.hypot(
        pointerAfter.x - pointerBefore.x,
        pointerAfter.y - pointerBefore.y,
      ) <= 1.5,
    );
  } catch (error) {
    failure = error;
  } finally {
    if (connected) {
      await client
        .callTool({ name: "turn_ended", arguments: {} })
        .catch(() => {});
      await client.close().catch(() => {});
    }
    if (host && exited) {
      if (host.exitCode === null && host.signalCode === null) {
        await writeFile(stopPath, "stop\n").catch((error) => {
          failure ??= error;
        });
      }
      let result = await Promise.race([
        exited,
        Bun.sleep(5_000).then(() => undefined),
      ]);
      if (!result) {
        host.kill("SIGTERM");
        result = await Promise.race([
          exited,
          Bun.sleep(2_000).then(() => undefined),
        ]);
        failure ??= new Error("Never engine did not stop cleanly");
      }
      evidence.engineExit = result ?? null;
      hostStopped = Boolean(result);
      if (
        !result ||
        result.code !== 0 ||
        result.signal ||
        result.error ||
        existsSync(engineSocket)
      ) {
        failure ??= new Error(
          `Never engine cleanup unconfirmed: ${JSON.stringify(result)}`,
        );
      }
    }
    if (hostStopped && policyCreated) {
      await rm(policyPath, { force: true }).catch((error) => {
        failure ??= error;
      });
    }
    evidence.policyFileRemoved = !policyCreated || !existsSync(policyPath);
    if (!evidence.policyFileRemoved)
      failure ??= new Error("Never policy cleanup unconfirmed");
    evidence.stderr = stderr.slice(-4_000);
    evidence.outcome = failure ? "failed" : "passed";
    if (failure)
      evidence.error =
        failure instanceof Error
          ? (failure.stack ?? failure.message)
          : String(failure);
    await writeFile(
      resolve(artifact, "foreground-never-evidence.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
  }
  if (failure) throw failure;
  return evidence;
}
