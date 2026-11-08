import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { bundleBuildId, NativeWorker, queryWorker } from "../src/native.js";
import { buildFixture } from "./native-fixture.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/lifecycle-${Date.now()}`);
await mkdir(directory, { recursive: true });
const installed = resolve(
  homedir(),
  "Applications/macOS Computer Use Worker.app",
);
assert.ok(
  existsSync(installed),
  `${installed} is missing: this suite needs the installed worker (bun run install:local)`,
);
process.env.MACOS_COMPUTER_USE_APP_PATH = installed;
const fixtureApp = await buildFixture(root);
const worker = new NativeWorker();
await worker.request("shutdown_if_idle");
worker.close();
await new Promise((resolve) => setTimeout(resolve, 400));
const clients = [
  new Client({ name: "lifecycle-one", version: "1" }),
  new Client({ name: "lifecycle-two", version: "1" }),
];
let outcome = "failed";
const observations: unknown[] = [];
try {
  await Promise.all(
    clients.map((client) =>
      client.connect(
        new StdioClientTransport({
          ...productLaunch(root, "mcp", {
            ...getDefaultEnvironment(),
            MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
            MACOS_COMPUTER_USE_APP_PATH: installed,
          }),
          stderr: "pipe",
        }),
      ),
    ),
  );
  // The suite starts the installed worker (bun run install:local); say so when it is missing
  // instead of failing on open's exit status.

  const launched = Bun.spawn(["open", "-n", installed], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const results = await Promise.all(
    clients.map((client) =>
      client.callTool({ name: "macos_permissions", arguments: {} }),
    ),
  );
  assert.equal(await launched.exited, 0);
  const data = results.map(
    (result) =>
      (result.structuredContent as { data: Record<string, unknown> }).data,
  );
  observations.push(...data);
  assert.equal(data[0].pid, data[1].pid);
  for (const item of data) {
    assert.equal(item.accessibility, true);
    assert.equal(item.screenRecording, true);
  }
  const again = await clients[0].callTool({
    name: "macos_permissions",
    arguments: {},
  });
  const after = (again.structuredContent as { data: Record<string, unknown> })
    .data;
  assert.equal(after.pid, data[0].pid);
  observations.push(after);
  assert.equal(
    after.buildId,
    await bundleBuildId(
      resolve(homedir(), "Applications/macOS Computer Use Worker.app"),
    ),
    "clients use the installed worker build",
  );
  // One client's long action must not stall another client: reads are answered while the
  // action waits, and conflicting input is refused immediately rather than queued.
  const fixtureState = resolve(directory, "fixture-state.json");
  const fixture = Bun.spawn(
    [
      resolve(fixtureApp, "Contents/MacOS/macos-computer-use-fixture"),
      fixtureState,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  try {
    for (let i = 0; i < 50 && !(await Bun.file(fixtureState).exists()); i++)
      await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 500));
    const target = String((await Bun.file(fixtureState).json()).pid);
    const observeA = (
      (
        await clients[0].callTool({
          name: "macos_observe",
          arguments: { app: target },
        })
      ).structuredContent as { data: { observationId: string } }
    ).data;
    const hold = clients[0].callTool({
      name: "macos_press_key",
      arguments: {
        observationId: observeA.observationId,
        key: "shift",
        durationMs: 3000,
      },
    });
    await new Promise((r) => setTimeout(r, 500));
    const started = Date.now();
    await clients[1].callTool({ name: "macos_permissions", arguments: {} });
    const readMs = Date.now() - started;
    const observeB = (
      (
        await clients[1].callTool({
          name: "macos_observe",
          arguments: { app: target },
        })
      ).structuredContent as { data: { observationId: string } }
    ).data;
    // A valid input (PR #14: a bare modifier is a hold, never a tap), so only the busy action
    // lock can refuse it.
    const conflicting = await clients[1].callTool({
      name: "macos_press_key",
      arguments: {
        observationId: observeB.observationId,
        key: "shift",
        durationMs: 50,
      },
    });
    const busyMs = Date.now() - started;
    await hold;
    observations.push({
      readMs,
      busyMs,
      conflicting: conflicting.structuredContent,
    });
    assert.ok(readMs < 1500, `another client's read waited ${readMs} ms`);
    assert.equal(
      (conflicting.structuredContent as { error?: { code: string } }).error
        ?.code,
      "action_busy",
      "conflicting input is refused while another client acts",
    );
    assert.ok(busyMs < 2500, "the refusal is immediate");
    await clients[0].callTool({ name: "turn_ended", arguments: {} });
    await clients[1].callTool({ name: "turn_ended", arguments: {} });
  } finally {
    fixture.kill();
  }
  // The menu-bar item (and its pause/stop controls) stays for the whole task, including idle
  // stretches between actions, and goes away when the task ends.
  const task = new NativeWorker();
  try {
    // Start a task with one feedback row. The Rust browser_activity takes the browser pid, a
    // browser operation and a delivery state (presentation_engine.inc.rs), not the legacy name.
    await task.request("browser_activity", {
      pid: process.pid,
      operation: "browser.name_session",
      delivery: "delivered_unverified",
    });
    await new Promise((r) => setTimeout(r, 31000));
    const idle = await task.request("feedback");
    observations.push({ idleTask: idle });
    assert.equal(
      idle.statusItemVisible,
      true,
      "item visible 31 s into an idle task",
    );
    await task.request("turn_ended");
    const ended = await task.request("feedback");
    assert.ok(
      ended.statusItemVisible === false || Number(ended.activeSessions) > 0,
      "item hides when the task ends",
    );
  } finally {
    task.close();
  }
  outcome = "passed";
} finally {
  await Promise.all(clients.map((client) => client.close()));
  // Leave no installed worker/window behind after the explicit singleton GUI launch to contaminate
  // a later display-attachment test. This query never launches a worker or kills an active task.
  const cleanup = await queryWorker("shutdown_if_idle").then(
    (result) => ({ ok: true, result }),
    (error) => ({ ok: false, error: String(error) }),
  );
  await new Promise((done) => setTimeout(done, 500));
  const remaining = await queryWorker("permissions").catch(() => undefined);
  observations.push({ cleanup, remainingPid: remaining?.pid ?? null });
  if (remaining) {
    outcome = "failed";
    process.exitCode = 1;
  }
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, observations }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
