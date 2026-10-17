import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import { bundleBuildId, NativeWorker } from "../src/native.js";

const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/lifecycle-${Date.now()}`);
await mkdir(directory, { recursive: true });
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
          command: "node",
          args: [resolve(root, "dist/server.js")],
          stderr: "pipe",
          // The suite calls tools outside the default core profile.
          env: {
            ...getDefaultEnvironment(),
            MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
          },
        }),
      ),
    ),
  );
  const launched = Bun.spawn(
    [
      "open",
      "-n",
      resolve(homedir(), "Applications/macOS Computer Use Worker.app"),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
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
      resolve(
        root,
        "build/macOS Computer Use Fixture.app/Contents/MacOS/macos-computer-use-fixture",
      ),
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
    const conflicting = await clients[1].callTool({
      name: "macos_press_key",
      arguments: { observationId: observeB.observationId, key: "shift" },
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
    await task.request("browser_activity", { name: "Lifecycle task" });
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
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, observations }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
