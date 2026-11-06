// VM-only native fixture: one public observation, one batch request, independent effect readback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { batchResizeFinalCapture } from "./batch-resize-final-capture.js";
import { batchResizeSourceRace } from "./batch-resize-source-race.js";
import { eventually } from "./batch-support.js";
import { batchVisualSourceRace } from "./batch-visual-source-race.js";
import { batchVisualSourceSuccess } from "./batch-visual-source-success.js";
import { signForTests } from "./sign.js";

type Rect = { x: number; y: number; width: number; height: number };
type Geometry = Rect & { instance: string };
type FixtureEvent = {
  name: string;
  before?: Geometry;
  after?: Geometry;
  windowBefore?: Rect;
  windowAfter?: Rect;
  duplicate?: string;
  instance?: string;
};
type FixtureState = {
  pid: number;
  active: boolean;
  target: Geometry;
  window: Rect;
  sentinel: number;
  events: FixtureEvent[];
};
type Target = {
  elementId?: string;
  role?: string;
  title?: string;
  description?: string;
};
type Step = {
  status?: string;
  dispatched?: boolean;
  error?: { code?: string; outcome?: string };
};
type Envelope = {
  ok: boolean;
  error?: { code?: string; message?: string; outcome?: string };
  data?: {
    observationId?: string;
    elements?: Target[];
    truncated?: boolean;
    truncatedByTime?: boolean;
    appUnresponsive?: unknown;
    windows?: { windowId: number; title: string; onScreen: boolean }[];
    status?: string;
    steps?: Step[];
  };
};

export async function batchResizeSafety(context: {
  run: typeof import("./batch.js").run;
  root: string;
  dir: string;
  client: Client;
  env: Record<string, string>;
}) {
  const { run, root, dir, client, env } = context;
  const engineSocket =
    env.MACOS_COMPUTER_USE_ENGINE_SOCKET ??
    `${env.MACOS_COMPUTER_USE_SOCKET_PATH}.engine`;
  const artifact = resolve(dir, "batch-resize-safety-evidence.json");
  const app = resolve(dir, "resize-fixture/BatchResizeFixture.app");
  const binary = resolve(app, "Contents/MacOS/batch-resize-fixture");
  const statePath = resolve(dir, "batch-resize-fixture.json");
  const transcript: unknown[] = [];
  let sequence = 0;
  let pid = 0;
  let verifiedProcess: { pid: number; start: string } | undefined;
  let launchAttempted = false;
  let unsafeToContinue = false;
  let initialized: Promise<void> | undefined;
  const failures: { phase: string; error: unknown }[] = [];

  const readState = async (): Promise<FixtureState> =>
    JSON.parse(await readFile(statePath, "utf8")) as FixtureState;
  function ownedProcess(): number | undefined {
    const lines = execFileSync("/bin/ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
    }).split("\n");
    const matches = lines.filter(
      (line) => line.includes(binary) && line.includes(statePath),
    );
    if (matches.length > 1)
      throw new Error("multiple owned resize fixtures found");
    const found = Number(matches[0]?.trim().match(/^\d+/)?.[0] ?? 0);
    return Number.isSafeInteger(found) && found > 0 ? found : undefined;
  }
  function processStart(processId: number): string {
    const start = execFileSync(
      "/bin/ps",
      ["-p", String(processId), "-o", "lstart="],
      {
        encoding: "utf8",
      },
    ).trim();
    if (!start) throw new Error("resize fixture process start is unavailable");
    return start;
  }
  async function ensureFixture() {
    initialized ??= (async () => {
      if (
        process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
        execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
          encoding: "utf8",
        }).trim() !== "1"
      ) {
        throw new Error(
          "resize fixture is permitted only inside the verification VM",
        );
      }
      await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
      execFileSync(
        "xcrun",
        [
          "swiftc",
          "-swift-version",
          "5",
          "-framework",
          "AppKit",
          "e2e/BatchResizeFixture.swift",
          "-o",
          binary,
        ],
        { cwd: root, stdio: "pipe" },
      );
      await writeFile(
        resolve(app, "Contents/Info.plist"),
        `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.batch-resize</string><key>CFBundleName</key><string>Batch Resize Fixture</string><key>CFBundleExecutable</key><string>batch-resize-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
      );
      signForTests(app);
      launchAttempted = true;
      execFileSync("/usr/bin/open", ["-g", "-n", app, "--args", statePath], {
        stdio: "pipe",
      });
      const state = await eventually(
        () => readState().catch(() => undefined),
        (value) => !!value?.pid,
        "resize fixture launch",
        15_000,
      );
      assert.ok(state?.pid);
      pid = state.pid;
      assert.equal(
        ownedProcess(),
        pid,
        "fixture PID belongs to this exact owned bundle and state path",
      );
      const start = processStart(pid);
      assert.equal(
        ownedProcess(),
        pid,
        "fixture PID changed during verification",
      );
      verifiedProcess = { pid, start };
      assert.equal(state.active, false);
      // A new window's WindowServer row is absent or 2 pt wider for ~300 ms (runs of 2026-11-01
      // and 11-06); a refresh rightly refuses that change. Let launch finish before any case.
      await Bun.sleep(1000);
    })();
    await initialized;
  }
  async function command(
    value: string,
  ): Promise<{ state: FixtureState; event: FixtureEvent }> {
    const before = await readState();
    const temporary = `${statePath}.tmp.${++sequence}`;
    await writeFile(temporary, value);
    await rename(temporary, `${statePath}.cmd.${sequence}`);
    const state = await eventually(
      readState,
      (item) =>
        item.events
          .slice(before.events.length)
          .some((entry) => entry.name === `command_${value}`),
      `fixture command ${value}`,
    );
    const event = state.events
      .slice(before.events.length)
      .find((entry) => entry.name === `command_${value}`);
    assert.ok(event);
    return { state, event };
  }
  async function native(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Envelope> {
    try {
      const result = await client.callTool(
        { name, arguments: args },
        { timeout: 30_000 },
      );
      const first = result.content.find((item) => item.type === "text");
      const body = (result.structuredContent ??
        JSON.parse(first?.text ?? "null")) as Envelope | null;
      transcript.push({ name, args, result });
      if (!body || typeof body.ok !== "boolean") {
        if (name === "macos_batch") unsafeToContinue = true;
        throw new Error(`${name}: missing response envelope`);
      }
      const step = body.data?.steps?.[0];
      if (
        name === "macos_batch" &&
        !body.ok &&
        (!step ||
          step.dispatched !== false ||
          step.error?.outcome === "unknown")
      ) {
        unsafeToContinue = true;
      }
      return body;
    } catch (error) {
      if (name === "macos_batch") unsafeToContinue = true;
      transcript.push({ name, args, error: String(error) });
      throw error;
    }
  }
  async function observe() {
    // AX publication can precede WindowServer publication after this fixture launches.
    // Retry only an empty, complete read before any input; a wrong/nonunique window fails.
    const reply = await eventually(
      async () => {
        const current = await native("macos_observe", {
          app: String(pid),
          format: "json",
          limit: 500,
          depth: 30,
        });
        assert.equal(current.ok, true, JSON.stringify(current.error));
        assert.ok(current.data?.observationId);
        assert.equal(current.data.truncated, false);
        assert.ok(
          !current.data.truncatedByTime && !current.data.appUnresponsive,
        );
        const windows = current.data.windows ?? [];
        if (windows.length === 0) return undefined;
        assert.equal(
          windows.length,
          1,
          "fixture WindowServer window must be unique",
        );
        assert.equal(windows[0].title, "Batch Resize Fixture");
        assert.equal(windows[0].onScreen, true);
        assert.ok(
          Number.isSafeInteger(windows[0].windowId) && windows[0].windowId > 0,
        );
        return current;
      },
      (value) => value !== undefined,
      "fixture's observed on-screen WindowServer window",
      5_000,
    );
    assert.ok(reply?.data?.observationId);
    const rows = reply.data.elements ?? [];
    const target = rows.filter(
      (row) => row.role === "AXButton" && row.title === "Resize target",
    );
    const sentinel = rows.filter(
      (row) => row.role === "AXButton" && row.title === "Sentinel",
    );
    assert.equal(target.length, 1);
    assert.equal(sentinel.length, 1);
    assert.ok(target[0].elementId && sentinel[0].elementId);
    return {
      id: reply.data.observationId,
      target: target[0].elementId,
      sentinel: sentinel[0].elementId,
    };
  }
  const closeEnough = (left: number, right: number) =>
    Math.abs(left - right) <= 1;
  const deliveries = (state: FixtureState, from: number) =>
    state.events
      .slice(from)
      .filter(
        (entry) =>
          entry.name === "target_pressed" || entry.name === "target_clicked",
      );

  try {
    const cases = [
      ["same object widened", "widen"],
      ["same-label replacement", "replace"],
      ["same-label duplicate", "duplicate"],
      ["moved target", "move"],
      ["widened target in resized window", "grow-window"],
    ] as const;
    for (const [label, operation] of cases) {
      await run(`batch resize safety: ${label}`, async () => {
        if (unsafeToContinue)
          throw new Error(
            "prior input outcome is unknown; no later test input was sent",
          );
        await ensureFixture();
        await command("reset");
        const baseline = await readState();
        const observed = await observe();
        const changed = await command(operation);
        const before = changed.event.before;
        const after = changed.event.after;
        assert.ok(before && after);
        if (operation === "replace") {
          assert.notEqual(
            after.instance,
            before.instance,
            "the actual fixture object was replaced",
          );
          for (const key of ["x", "y", "width", "height"] as const)
            assert.ok(closeEnough(after[key], before[key]));
        } else {
          assert.equal(
            after.instance,
            before.instance,
            "the fixture retained the same object",
          );
          if (operation === "move") assert.ok(Math.abs(after.x - before.x) > 1);
          else {
            assert.ok(
              closeEnough(after.x, before.x) && closeEnough(after.y, before.y),
            );
            assert.ok(
              after.width > before.width + 1,
              "the target actually widened",
            );
          }
          if (operation === "duplicate")
            assert.ok(
              changed.event.duplicate &&
                changed.event.duplicate !== before.instance,
            );
          if (operation === "grow-window") {
            assert.ok(changed.event.windowBefore && changed.event.windowAfter);
            assert.ok(
              changed.event.windowAfter.width >
                changed.event.windowBefore.width + 1,
            );
          }
        }
        const steps =
          operation === "widen"
            ? [{ type: "click", elementId: observed.target }]
            : [
                { type: "click", elementId: observed.target },
                { type: "click", elementId: observed.sentinel },
              ];
        let inputMayHaveBeenSent = true;
        try {
          const result = await native("macos_batch", {
            app: String(pid),
            observationId: observed.id,
            steps,
          });
          const first = result.data?.steps?.[0];
          if (
            !result.ok &&
            first?.dispatched === false &&
            first.error?.outcome !== "unknown"
          )
            inputMayHaveBeenSent = false;
          if (operation === "widen") {
            assert.equal(result.ok, true, JSON.stringify(result.error));
            assert.equal(first?.status, "dispatched");
            await eventually(
              readState,
              (state) => deliveries(state, baseline.events.length).length >= 1,
              "resize press delivered",
            );
          } else {
            assert.equal(result.ok, false);
            assert.ok(
              ["stale_target", "element_changed"].includes(
                String(result.error?.code),
              ),
              JSON.stringify(result.error),
            );
            assert.equal(first?.dispatched, false);
            assert.equal(result.data?.steps?.[1]?.status, "not_executed");
          }
          await Bun.sleep(300);
          const final = await readState();
          const delivered = deliveries(final, baseline.events.length);
          if (
            operation !== "widen" &&
            (delivered.length !== 0 || final.sentinel !== baseline.sentinel)
          )
            unsafeToContinue = true;
          assert.equal(
            delivered.length,
            operation === "widen" ? 1 : 0,
            "exact target delivery count",
          );
          if (operation === "widen")
            assert.equal(delivered[0].instance, before.instance);
          assert.equal(
            final.sentinel,
            baseline.sentinel,
            "the later sentinel did not run",
          );
          assert.equal(final.active, false);
          inputMayHaveBeenSent = false;
          return {
            change: changed.event,
            result,
            delivered,
            sentinel: final.sentinel,
          };
        } catch (error) {
          if (inputMayHaveBeenSent) unsafeToContinue = true;
          throw error;
        }
      });
    }
    await run(
      "batch resize safety: competing read preserves its look",
      async () => {
        if (unsafeToContinue)
          throw new Error(
            "prior input outcome is unknown; no later test input was sent",
          );
        await ensureFixture();
        try {
          return await batchResizeSourceRace({
            engineSocket,
            pid,
            dir,
            command,
            readState,
          });
        } catch (error) {
          unsafeToContinue = true;
          throw error;
        }
      },
    );
    await run(
      "batch visual source: competing reads preserve their authority",
      async () => {
        if (unsafeToContinue)
          throw new Error(
            "prior input outcome is unknown; no later test input was sent",
          );
        await ensureFixture();
        try {
          return await batchVisualSourceRace({
            engineSocket,
            pid,
            dir,
            command,
            readState,
          });
        } catch (error) {
          unsafeToContinue = true;
          throw error;
        }
      },
    );
    await run(
      "batch visual source: uncontended OCR target dispatches once",
      async () => {
        if (unsafeToContinue)
          throw new Error(
            "prior input outcome is unknown; no later test input was sent",
          );
        await ensureFixture();
        try {
          return await batchVisualSourceSuccess({
            engineSocket,
            pid,
            dir,
            command,
            readState,
          });
        } catch (error) {
          unsafeToContinue = true;
          throw error;
        }
      },
    );
    await run(
      "batch resize safety: requested final capture is fresh and acknowledged",
      async () => {
        if (unsafeToContinue)
          throw new Error(
            "prior input outcome is unknown; no later test input was sent",
          );
        await ensureFixture();
        try {
          return await batchResizeFinalCapture({
            root,
            dir,
            env,
            engineSocket,
            pid,
            command,
            readState,
          });
        } catch (error) {
          unsafeToContinue = true;
          throw error;
        }
      },
    );
  } catch (error) {
    failures.push({ phase: "work", error });
  } finally {
    const last = await readState().catch(() => undefined);
    let cleanup: { attempted: boolean; exited: boolean; error?: string } = {
      attempted: launchAttempted,
      exited: true,
    };
    try {
      const running = launchAttempted ? ownedProcess() : undefined;
      if (running) {
        let refusal: Error | undefined;
        if (
          !verifiedProcess ||
          pid !== verifiedProcess.pid ||
          running !== verifiedProcess.pid
        ) {
          refusal = new Error(
            "owned fixture PID changed or was not verified; no signal sent",
          );
        } else if (processStart(running) !== verifiedProcess.start) {
          refusal = new Error(
            "owned fixture process start changed; no signal sent",
          );
        } else {
          const current = ownedProcess();
          if (current !== undefined && current !== verifiedProcess.pid) {
            refusal = new Error(
              "owned fixture PID changed during cleanup; no signal sent",
            );
          } else if (current === verifiedProcess.pid) {
            const quitSequence = ++sequence;
            const temporary = `${statePath}.tmp.${quitSequence}`;
            await writeFile(temporary, "quit");
            await rename(temporary, `${statePath}.cmd.${quitSequence}`);
            await eventually(
              async () => ownedProcess(),
              (value) => value === undefined,
              "resize fixture exit",
              5_000,
            );
          }
        }
        if (refusal) {
          failures.push({ phase: "cleanup", error: refusal });
          cleanup = {
            attempted: launchAttempted,
            exited: false,
            error: refusal.message,
          };
        }
      }
    } catch (error) {
      failures.push({ phase: "cleanup", error });
      cleanup = {
        attempted: launchAttempted,
        exited: false,
        error: String(error),
      };
    }
    try {
      await writeFile(
        artifact,
        JSON.stringify(
          {
            pid,
            verifiedProcess,
            unsafeToContinue,
            transcript,
            last,
            cleanup,
            failures: failures.map(({ phase, error }) => ({
              phase,
              error:
                error instanceof Error
                  ? (error.stack ?? error.message)
                  : String(error),
            })),
          },
          null,
          2,
        ),
      );
    } catch (error) {
      failures.push({ phase: "artifact", error });
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `resize fixture failed (${failures.map(({ phase }) => phase).join(", ")}); evidence: ${artifact}`,
    );
  }
}
