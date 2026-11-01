// VM-only: a real competing script gate during a caller-requested batch capture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { eventually, type Json, ok } from "./batch-support.js";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { signForTests } from "./sign.js";

type Fixture = {
  pid: number;
  count: number;
  events: { name: string; at: number }[];
};
type GateReceipt = {
  enteredAt: number;
  finishedAt?: number;
  released?: boolean;
};

export async function batchOriginalGeneration(context: {
  run: typeof import("./batch.js").run;
  call: typeof import("./batch.js").call;
  client: typeof import("./batch.js").client;
  root: typeof import("./batch.js").root;
  env: typeof import("./batch.js").env;
  dir: typeof import("./batch.js").dir;
  app: typeof import("./batch.js").app;
}) {
  const { run, call, client, root, env, dir, app } = context;
  await run(
    "batch capture cannot refresh an externally invalidated plan",
    async () => {
      assert.equal(
        process.env.MACOS_COMPUTER_USE_E2E_VM,
        "1",
        "VM-only generation fixture",
      );
      const fixtureRoot = resolve(dir, "generation-fixture");
      const appPath = resolve(fixtureRoot, "Batch Generation Fixture.app");
      const contents = resolve(appPath, "Contents");
      const state = resolve(fixtureRoot, "fixture.json");
      const artifact = resolve(dir, "batch-original-generation.json");
      const arm = `${state}.arm`;
      const enteredPath = `${state}.entered`;
      const release = `${state}.release`;
      const donePath = `${state}.done`;
      const evidence: Record<string, unknown> = { scripts: [] };
      const save = () =>
        writeFile(artifact, `${JSON.stringify(evidence, null, 2)}\n`);
      const readState = async (): Promise<Fixture> =>
        JSON.parse(await readFile(state, "utf8"));
      const readGate = async (path: string): Promise<GateReceipt> =>
        JSON.parse(await readFile(path, "utf8"));
      const abort = new AbortController();
      let fixture: BackgroundApp | undefined;
      let peer: Client | undefined;
      let pending: ReturnType<Client["callTool"]> | undefined;
      let terminal = false;
      let scriptStarted = false;
      let primaryFailed = false;
      let primaryFailure: unknown;
      let scenarioResult: Record<string, unknown> | undefined;
      const cleanupErrors: Error[] = [];
      const recordCleanupError = (message: string, cause?: unknown) => {
        cleanupErrors.push(
          new Error(
            cause === undefined ? message : `${message}: ${String(cause)}`,
            {
              cause,
            },
          ),
        );
      };
      const notes: {
        at: number;
        progress: number;
        total?: number;
        message?: string;
      }[] = [];
      try {
        await mkdir(resolve(contents, "MacOS"), { recursive: true });
        execFileSync(
          "xcrun",
          [
            "swiftc",
            "-swift-version",
            "5",
            "-framework",
            "AppKit",
            resolve(root, "e2e/BatchGenerationFixture.swift"),
            "-o",
            resolve(contents, "MacOS/generation-fixture"),
          ],
          { cwd: root, stdio: "pipe", timeout: 30_000 },
        );
        await writeFile(
          resolve(contents, "Info.plist"),
          `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.batch-generation</string><key>CFBundleName</key><string>Batch Generation Fixture</string><key>CFBundleExecutable</key><string>generation-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
        );
        signForTests(appPath);
        fixture = await launchInBackground(appPath, [state], async () =>
          existsSync(state) ? (await readState()).pid : undefined,
        );
        peer = new Client({
          name: "batch-generation-competing-script",
          version: "1",
        });
        await peer.connect(
          new StdioClientTransport({
            ...productLaunch(root, "mcp", env),
            stderr: "pipe",
          }),
        );
        const script = async (targetApp = String(fixture!.pid)) => {
          const beganAt = Date.now();
          const response = await peer!.callTool(
            {
              name: "macos_script",
              arguments: {
                app: targetApp,
                script: "return 7",
                allowAutomationPrompt: false,
              },
            },
            { timeout: 15_000 },
          );
          const data =
            response.structuredContent ??
            JSON.parse(
              (response.content as { type: string; text?: string }[]).find(
                (item) => item.type === "text",
              )?.text ?? "null",
            );
          (evidence.scripts as Json[]).push({
            beganAt,
            returnedAt: Date.now(),
            isError: response.isError,
            data,
          });
          await save();
          assert.notEqual(response.isError, true, JSON.stringify(data));
          assert.equal((data as Json)?.ok, true, JSON.stringify(data));
          assert.equal(
            (data as Json)?.data?.app?.pid,
            Number(targetApp),
            "script gate targeted the requested app",
          );
          return data;
        };
        // Warm the signed helper before taking the authorizing look; no app AppleEvent is sent.
        evidence.warmup = await script();
        const observed = await call("macos_observe", {
          app: String(fixture.pid),
          format: "json",
          limit: 1000,
          depth: 30,
        });
        ok(observed, "original explicit observation");
        assert.equal(observed.data.truncated, false);
        const target = (observed.data.elements as Json[]).find(
          (row) => row.identifier === "generation.increment",
        );
        assert.ok(target?.elementId);
        const before = await readState();
        evidence.before = before;
        const startedAt = Date.now();
        let enteredWait: (() => void) | undefined;
        const waitEntry = new Promise<void>((resolveEntry) => {
          enteredWait = resolveEntry;
        });
        pending = client.callTool(
          {
            name: "macos_batch",
            arguments: {
              app: String(fixture.pid),
              observationId: observed.data.observationId,
              steps: [
                { type: "wait", ms: 4000 },
                { type: "capture" },
                { type: "click", elementId: target.elementId },
              ],
            },
          },
          {
            timeout: 30_000,
            signal: abort.signal,
            onprogress: (note) => {
              notes.push({ at: Date.now(), ...note });
              if ((note.message ?? "").includes("(wait)")) enteredWait?.();
            },
          },
        );
        void pending.then(
          () => {
            terminal = true;
          },
          () => {
            terminal = true;
          },
        );
        await Promise.race([
          waitEntry,
          pending.then(() => {
            throw new Error("batch ended before wait entry");
          }),
          Bun.sleep(3000).then(() => {
            throw new Error("batch wait progress not received");
          }),
        ]);
        await writeFile(arm, "arm\n");
        const gate = await eventually(
          async () =>
            existsSync(enteredPath) ? await readGate(enteredPath) : null,
          (value) => value !== null,
          "fixture entered a real AX window read",
          8_000,
        );
        assert.ok(gate);
        assert.equal(
          terminal,
          false,
          "batch is still active at fixture read entry",
        );
        assert.equal(existsSync(donePath), false, "fixture read is still held");
        scriptStarted = true;
        const scriptAt = Date.now();
        const competing = await script();
        const scriptDoneAt = Date.now();
        evidence.race = {
          startedAt,
          gate,
          scriptAt,
          scriptDoneAt,
          competing,
          notes,
        };
        await save();
        assert.equal(
          existsSync(donePath),
          false,
          "fixture read remained held until the external script finished",
        );
        await writeFile(release, "release\n");
        const gateDone = await eventually(
          async () => (existsSync(donePath) ? await readGate(donePath) : null),
          (value) => value !== null,
          "fixture AX gate released",
          5_000,
        );
        assert.ok(gateDone?.released, "the fixture did not time out");
        assert.ok(
          gateDone.enteredAt <= scriptAt &&
            scriptDoneAt <= gateDone.finishedAt!,
        );
        const result = await pending;
        terminal = true;
        const content = result.content as {
          type: string;
          text?: string;
          data?: string;
        }[];
        const envelope = (result.structuredContent ??
          JSON.parse(
            content.find((item) => item.type === "text")?.text ?? "null",
          )) as Json;
        const data = envelope?.data as Json;
        evidence.batch = {
          envelope,
          notes,
          gateDone,
          afterBatch: await readState(),
        };
        await save();
        assert.equal(result.isError, true, JSON.stringify(envelope));
        assert.equal(envelope.ok, false);
        assert.equal(data.status, "stopped");
        assert.equal(
          envelope.error?.code,
          "observation_required",
          JSON.stringify(envelope.error),
        );
        assert.equal(data.stoppedAt, 2);
        assert.equal(data.steps[0].status, "waited");
        assert.equal(
          data.steps[1].status,
          "captured",
          "the explicit paired capture really succeeded",
        );
        assert.equal(data.steps[1].observationValid, true);
        assert.equal(data.steps[2].status, "failed");
        assert.equal(data.steps[2].dispatched, false);
        assert.equal(
          (await readState()).count,
          before.count,
          "the preplanned Increment was never sent",
        );
        const capture = data.steps[1].capture;
        assert.equal(data.requiresObservation, false);
        assert.equal(data.observationId, capture.observationId);
        assert.notEqual(data.observationId, observed.data.observationId);
        assert.equal(capture.coherence.mode, "validated_before_after");
        const image = content[capture.screenshot.contentIndex];
        assert.equal(image?.type, "image");
        const png = Buffer.from(image?.data ?? "", "base64");
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        await writeFile(resolve(dir, "batch-original-generation.png"), png);
        const freshTarget = (capture.elements as Json[]).find(
          (row) => row.identifier === "generation.increment",
        );
        assert.ok(freshTarget?.elementId);
        // This is a new deliberate action based on the explicitly published capture, not a replay.
        const fresh = await call("macos_click", {
          observationId: capture.observationId,
          elementId: freshTarget.elementId,
        });
        ok(fresh, "distinct action using the newly published capture");
        const after = await eventually(
          readState,
          (value) => value.count === before.count + 1,
          "fresh action reaches fixture",
        );
        assert.equal(
          after.events.filter((event) => event.name === "increment").length,
          1,
        );
        evidence.final = { after, fresh: fresh.data };
        await save();
        // A gate in the suite's other fixture must not stop this app's preplanned input.
        const otherPid = app();
        assert.ok(Number(otherPid) > 0 && Number(otherPid) !== fixture.pid);
        const again = await call("macos_observe", {
          app: String(fixture.pid),
          format: "json",
          limit: 1000,
          depth: 30,
        });
        ok(again, "new observation before unrelated-app gate");
        const againTarget = (again.data.elements as Json[]).find(
          (row) => row.identifier === "generation.increment",
        );
        assert.ok(againTarget?.elementId);
        let unrelatedWait: (() => void) | undefined;
        const unrelatedWaitEntry = new Promise<void>((resolveEntry) => {
          unrelatedWait = resolveEntry;
        });
        const unrelatedStartedAt = Date.now();
        terminal = false;
        pending = client.callTool(
          {
            name: "macos_batch",
            arguments: {
              app: String(fixture.pid),
              observationId: again.data.observationId,
              steps: [
                { type: "wait", ms: 8000 },
                { type: "capture" },
                { type: "click", elementId: againTarget.elementId },
              ],
            },
          },
          {
            timeout: 30_000,
            signal: abort.signal,
            onprogress: (note) => {
              notes.push({ at: Date.now(), ...note });
              if ((note.message ?? "").includes("(wait)")) unrelatedWait?.();
            },
          },
        );
        void pending.then(
          () => {
            terminal = true;
          },
          () => {
            terminal = true;
          },
        );
        await Promise.race([
          unrelatedWaitEntry,
          pending.then(() => {
            throw new Error("unrelated-gate batch ended before wait entry");
          }),
          Bun.sleep(3000).then(() => {
            throw new Error("unrelated-gate wait progress not received");
          }),
        ]);
        const unrelatedScript = await script(otherPid);
        const unrelatedDoneAt = Date.now();
        assert.equal(
          terminal,
          false,
          "unrelated-app script completed while the batch was still running",
        );
        assert.ok(
          unrelatedDoneAt - unrelatedStartedAt < 7500,
          "the other app's gate advanced before the wait ended",
        );
        const unrelatedResult = await pending;
        terminal = true;
        const unrelatedContent = unrelatedResult.content as {
          type: string;
          text?: string;
        }[];
        const unrelatedEnvelope = (unrelatedResult.structuredContent ??
          JSON.parse(
            unrelatedContent.find((item) => item.type === "text")?.text ??
              "null",
          )) as Json;
        const unrelatedData = unrelatedEnvelope?.data as Json;
        evidence.unrelated = {
          otherPid,
          unrelatedStartedAt,
          unrelatedDoneAt,
          script: unrelatedScript,
          envelope: unrelatedEnvelope,
          fixture: await readState(),
        };
        await save();
        assert.notEqual(
          unrelatedResult.isError,
          true,
          JSON.stringify(unrelatedEnvelope),
        );
        assert.equal(unrelatedEnvelope.ok, true);
        assert.equal(unrelatedData.status, "completed");
        assert.equal(unrelatedData.steps[0].status, "waited");
        assert.equal(unrelatedData.steps[1].status, "captured");
        assert.equal(unrelatedData.steps[2].status, "dispatched");
        const afterUnrelated = await eventually(
          readState,
          (value) => value.count === after.count + 1,
          "unrelated gate did not block Increment",
        );
        assert.equal(
          afterUnrelated.events.filter((event) => event.name === "increment")
            .length,
          2,
        );
        evidence.unrelatedFinal = afterUnrelated;
        await save();
        scenarioResult = {
          gate: gateDone,
          status: data.status,
          stoppedAt: data.stoppedAt,
          before: before.count,
          after: after.count,
          unrelatedAfter: afterUnrelated.count,
        };
      } catch (error) {
        primaryFailed = true;
        primaryFailure = error;
        evidence.failure =
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error);
      } finally {
        // Release the fixture before settling the request; never replay an uncertain action.
        if (fixture) {
          try {
            await writeFile(release, "cleanup\n");
          } catch (error) {
            recordCleanupError("gate release", error);
          }
        }
        if (pending && !terminal) {
          try {
            abort.abort();
            await Promise.race([pending.catch(() => {}), Bun.sleep(5000)]);
            if (!terminal)
              recordCleanupError(
                "cancelled batch did not settle within 5 seconds",
              );
          } catch (error) {
            recordCleanupError("batch cancellation", error);
          }
        }
        const finalFixture = await readState().catch(() => null);
        try {
          await peer?.close();
        } catch (error) {
          recordCleanupError("peer close", error);
        }
        if (fixture) {
          try {
            fixture.kill();
          } catch (error) {
            recordCleanupError("fixture termination", error);
          }
          let exited = false;
          try {
            await Promise.race([
              fixture.exited.then(() => {
                exited = true;
              }),
              Bun.sleep(5000),
            ]);
          } catch (error) {
            recordCleanupError("fixture exit", error);
          }
          if (!exited)
            recordCleanupError("test fixture did not exit within 5 seconds");
        }
        evidence.cleanup = {
          terminal,
          scriptStarted,
          notes,
          gate: await readGate(donePath).catch(() => null),
          fixture: finalFixture,
          cleanupErrors: cleanupErrors.map((error) => error.message),
        };
        try {
          await save();
        } catch (error) {
          recordCleanupError("artifact write", error);
        }
      }
      if (primaryFailed) {
        if (cleanupErrors.length) {
          throw new AggregateError(
            [primaryFailure, ...cleanupErrors],
            `Scenario failed: ${String(primaryFailure)}; cleanup also failed: ${cleanupErrors.map((error) => error.message).join("; ")}`,
          );
        }
        throw primaryFailure;
      }
      if (cleanupErrors.length)
        throw new AggregateError(
          cleanupErrors,
          `Scenario cleanup failed: ${cleanupErrors.map((error) => error.message).join("; ")}`,
        );
      assert.ok(scenarioResult, "scenario result is missing");
      return scenarioResult;
    },
  );
}
