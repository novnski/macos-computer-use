// Released engine, CLI-backed MCP and JS refuse before any Agent Desk mutation.
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { desktopLab } from "./rust-desktop-lab.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import { resultText } from "./rust-js-connection.js";
import { data, eventually } from "./rust-system-lifecycle-helpers.js";

const lab = await desktopLab("agent-desk-exclusion");
const client = new Client({ name: "agent-desk-exclusion", version: "1" });
const evidence: Record<string, unknown> = {};
const snapshots: unknown[] = [];
const receipts: unknown[] = [];
const failures: unknown[] = [];
let seededJournal: { path: string; bytes: string } | undefined;
try {
  const fixture = await lab.launchFixture();
  const appPath = resolve(lab.artifact, "Rust Desktop Fixture.app");
  await lab.stopHost();
  const before = await eventually(
    async () => lab.probe(),
    (probe) =>
      probe.displayListComplete &&
      probe.windowListComplete &&
      probe.displays.length > 0 &&
      probe.windows.some(
        (window) =>
          window.pid === fixture.pid &&
          fixture.windows.some((row) => row.windowId === window.id),
      ),
    "fixture window is published before exclusion checks",
  );
  assert.equal(before.inputCounts.length, 2);
  assert(
    before.inputCounts.every(
      (counts) => counts.length > 0 && counts.every(Number.isSafeInteger),
    ),
  );
  const fixtureBefore = await lab.readState();
  assert.equal(fixtureBefore.pid, fixture.pid);
  assert(
    Number.isFinite(fixtureBefore.launchedAt) && fixtureBefore.launchedAt > 0,
  );
  assert.equal(
    fixtureBefore.executable,
    resolve(appPath, "Contents/MacOS/rust-desktop-fixture"),
  );
  const window = fixtureBefore.windows[0];
  assert(window);
  const baselineWindows = before.windows.filter((row) => row.layer === 0);
  assert(
    baselineWindows.some(
      (row) => row.pid === fixture.pid && row.id === window.windowId,
    ),
  );
  assert(
    baselineWindows.some((row) => row.pid !== fixture.pid),
    "non-target windows are observable",
  );
  const original = {
    X: window.frame.x + 40,
    Y: window.frame.y,
    Width: window.frame.width,
    Height: window.frame.height,
  };
  assert(
    before.displays.some(
      ({ bounds }) =>
        original.X >= bounds.x &&
        original.Y >= bounds.y &&
        original.X + original.Width <= bounds.x + bounds.width &&
        original.Y + original.Height <= bounds.y + bounds.height,
    ),
    "seeded restoration frame is within an observed display",
  );
  const stateDir = resolve(lab.privateDirectory, "desktop-state");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const metadata = await lstat(stateDir);
  assert(metadata.isDirectory() && metadata.uid === process.getuid?.());
  assert.equal(metadata.mode & 0o077, 0);
  assert.equal(await realpath(stateDir), stateDir);
  const journal = resolve(stateDir, "agent-desk.json");
  const seed = JSON.stringify({
    version: 1,
    entries: [
      {
        pid: fixtureBefore.pid,
        bundleId: lab.bundleId,
        executable: fixtureBefore.executable,
        launchedAt: fixtureBefore.launchedAt,
        windowId: window.windowId,
        original,
      },
    ],
  });
  await writeFile(journal, seed, { flag: "wx", mode: 0o600 });
  seededJournal = { path: journal, bytes: seed };
  evidence.seededJournal = seededJournal;
  const journalIdentity = await lstat(journal);
  evidence.before = before;
  const unchanged = async (label: string) => {
    const after = lab.probe();
    const currentFixture = await lab.readState();
    snapshots.push({ label, after, fixture: currentFixture });
    assert.equal(
      after.displayListComplete,
      true,
      `${label}: incomplete display list`,
    );
    assert.equal(
      after.windowListComplete,
      true,
      `${label}: incomplete window list`,
    );
    assert(
      after.displays.length > 0 && after.windows.length > 0,
      `${label}: empty snapshot`,
    );
    assert.deepEqual(after.displays, before.displays, label);
    assert.deepEqual(after.pointer, before.pointer, label);
    assert.equal(after.frontmost.pid, before.frontmost.pid, label);
    assert.deepEqual(after.inputCounts, before.inputCounts, label);
    assert.deepEqual(currentFixture.windows, fixtureBefore.windows, label);
    for (const window of baselineWindows) {
      const live = after.windows.find(
        (row) =>
          row.layer === 0 && row.id === window.id && row.pid === window.pid,
      );
      assert(
        live,
        `${label}: window ${window.id} from PID ${window.pid} disappeared`,
      );
      assert.deepEqual(
        live.bounds,
        window.bounds,
        `${label}: window ${window.id} moved`,
      );
    }
    assert.equal(
      after.windows.filter((row) => row.layer === 0).length,
      baselineWindows.length,
      `${label}: new layer-zero window appeared`,
    );
    const liveJournal = await lstat(journal);
    assert.equal(
      liveJournal.ino,
      journalIdentity.ino,
      `${label}: journal replaced`,
    );
    assert.equal(
      liveJournal.mtimeMs,
      journalIdentity.mtimeMs,
      `${label}: journal rewritten`,
    );
    assert.equal(
      await readFile(journal, "utf8"),
      seed,
      `${label}: prior journal changed`,
    );
  };

  await lab.startHost();

  const status = data<{
    enabled: boolean;
    capability: { available: boolean; reason: string };
    lastRecovery: unknown;
    journal: { path: string; locked: boolean; dirty: boolean };
  }>(await lab.call({ method: "agent_desk", action: "status" }));
  assert.equal(status.enabled, false);
  assert.equal(status.capability.available, false);
  assert.equal(status.capability.reason, "excluded_from_release");
  assert.equal(status.lastRecovery, null);
  assert.equal(status.journal.path, journal);
  assert.equal(status.journal.locked, false);
  assert.equal(status.journal.dirty, false);
  evidence.status = status;
  await unchanged("startup preserved prior journal and windows");
  const environment = privateEngineEnvironment(
    lab.root,
    {
      ...process.env,
      MACOS_COMPUTER_USE_ENGINE_SOCKET: resolve(
        lab.privateDirectory,
        "engine.sock",
      ),
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    },
    "engine-host",
  );
  const launch = productLaunch(lab.root, "mcp", environment);
  await client.connect(
    new StdioClientTransport({
      ...launch,
      args: [...launch.args, "--no-launch"],
      stderr: "pipe",
    }),
  );
  await unchanged("CLI-backed session connected without effects");

  for (const action of [
    "enable",
    "move",
    "adopt_launched",
    "release",
    "disable",
  ]) {
    const reply = await lab.call({
      method: "agent_desk",
      action,
      target: { kind: "pid", pid: fixture.pid },
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "agent_desk_unavailable");
    assert.equal(reply.error?.outcome, "refused");
    await unchanged(`engine ${action} refused`);
  }
  const engineStart = await lab.call({
    method: "start_app",
    app: appPath,
    onAgentDesk: true,
  });
  assert.equal(engineStart.ok, false);
  assert.equal(engineStart.error?.code, "agent_desk_unavailable");
  assert.equal(engineStart.error?.outcome, "refused");
  await unchanged("engine launch with Desk refused");

  const { tools } = await client.listTools();
  assert(!tools.some((tool) => tool.name === "macos_agent_desk"));
  assert(tools.some((tool) => tool.name === "macos_layout"));
  const publicStatus = await client.callTool({
    name: "macos_agent_desk",
    arguments: { action: "status" },
  });
  const publicStatusData = publicStatus.structuredContent as
    | { data?: typeof status }
    | undefined;
  assert.equal(publicStatus.isError === true, false);
  assert.equal(
    publicStatusData?.data?.capability.reason,
    "excluded_from_release",
  );
  receipts.push({ publicStatus });
  for (const [name, args] of [
    ["macos_agent_desk", { action: "enable" }],
    ["macos_agent_desk", { action: "move", app: String(fixture.pid) }],
    ["macos_agent_desk", { action: "release", app: String(fixture.pid) }],
    ["macos_agent_desk", { action: "disable" }],
    ["macos_start_app", { app: appPath, onAgentDesk: true }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    receipts.push({ name, args, result });
    assert.equal(result.isError, true, resultText(result));
    const output = result.structuredContent as
      | { error?: { code?: string } }
      | undefined;
    assert.equal(output?.error?.code, "agent_desk_unavailable");
    await unchanged(`CLI-backed MCP ${name} refused`);
  }
  for (const code of [
    'await cua.agentDesk({ action: "enable" });',
    `await cua.launch(${JSON.stringify(appPath)}, { onAgentDesk: true });`,
  ]) {
    const result = await client.callTool({ name: "js", arguments: { code } });
    receipts.push({ code, result });
    assert.equal(result.isError, true, resultText(result));
    assert.match(resultText(result), /\bagent_desk_unavailable\b/);
    await unchanged("CLI-backed JavaScript Desk request refused");
  }
} catch (error) {
  failures.push(error);
} finally {
  await client.close().catch((error) => failures.push(error));
  await lab.close().catch((error) => failures.push(error));
  if (seededJournal) {
    try {
      assert.equal(
        await readFile(seededJournal.path, "utf8"),
        seededJournal.bytes,
        "prior journal preserved through shutdown",
      );
    } catch (error) {
      failures.push(error);
    }
  }
  await writeFile(
    resolve(lab.artifact, "agent-desk-exclusion.json"),
    JSON.stringify(
      {
        suite: "agent-desk-exclusion",
        ok: failures.length === 0,
        errors: failures.map(String),
        evidence,
        snapshots,
        receipts,
      },
      null,
      2,
    ),
  );
}
if (failures.length) throw new AggregateError(failures, "Agent Desk exclusion");
console.log(`PASS Agent Desk release exclusion; artifact ${lab.artifact}`);
