// Real operator panels and native Save effects. No synthetic Teach response or approval bypass.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productExecutable } from "../scripts/product-entrypoints.js";
import { searchProjectionWire } from "./rust-search-projection-wire.js";
import { socketPath } from "./socket-dir.js";
import { fixtureBundle, type setup } from "./workflow-harness.js";

export async function teachCaptureOutput(context: {
  h: Awaited<ReturnType<typeof setup>>;
  workerPid: number;
  panelAt: () => Promise<unknown>;
  noPanels: () => Promise<boolean>;
}) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const { h, workerPid, panelAt, noPanels } = context;
  const directory = resolve(h.dir, "teach-capture-output");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const engineSocket =
    h.env.MACOS_COMPUTER_USE_ENGINE_SOCKET ??
    h.env.MACOS_COMPUTER_USE_SOCKET_PATH + ".engine";
  const relay = socketPath("teach-capture-output.sock");
  const proxy = await searchProjectionWire(relay, engineSocket);
  const clients: Client[] = [];
  const evidence: unknown[] = [];
  const report: Record<string, unknown> = { outcome: "failed", evidence };
  const steps = [
    {
      explanation: "Save the fixture once.",
      anchor: { target: { role: "AXButton", identifier: "workflow.save" } },
      actions: [
        {
          do: "click",
          target: { role: "AXButton", identifier: "workflow.save" },
        },
      ],
    },
  ];
  const saved = async () =>
    (await h.readState()).events.filter(
      (entry: { name: string }) => entry.name === "saved",
    ).length;
  const captures = (start: number) =>
    proxy.frames
      .slice(start)
      .filter(
        (frame) =>
          (frame.request.request as { method?: string })?.method === "teach",
      );
  const fileFrom = (
    content: Awaited<ReturnType<Client["callTool"]>>["content"],
  ) =>
    content.flatMap((block) => {
      if (block.type !== "text") return [];
      try {
        const value = JSON.parse(block.text);
        return value.imageFile
          ? [value.imageFile as { path: string; bytes: number }]
          : [];
      } catch {
        return [];
      }
    });
  async function connect(mode: "inline" | "file") {
    const client = new Client({ name: "teach-capture-" + mode, version: "1" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: productExecutable(
          resolve(import.meta.dir, ".."),
          "mcu-server",
          h.env,
        ),
        env: {
          ...h.env,
          MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE: "app",
          MACOS_COMPUTER_USE_ENGINE_SOCKET: relay,
          MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
          MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
          MACOS_COMPUTER_USE_IMAGE_OUTPUT: mode,
        },
        stderr: "pipe",
      }),
    );
    assert.ok(
      proxy.frames.some(
        (frame) =>
          (
            frame.reply.data as {
              method?: string;
              data?: { captureArtifactV1?: boolean };
            }
          )?.data?.captureArtifactV1 === true,
      ),
      "private engine advertises C2",
    );
    return client;
  }
  async function runTeach(
    client: Client,
    kind: "direct" | "js",
    capture: boolean,
    emit = true,
  ) {
    const start = proxy.frames.length;
    const pending =
      kind === "direct"
        ? h.call(
            client,
            "macos_teach",
            { app: fixtureBundle, steps, capture },
            120_000,
          )
        : h.js(
            client,
            "var captureTeach=await cua.teach(" +
              JSON.stringify(fixtureBundle) +
              "," +
              JSON.stringify(steps) +
              "," +
              JSON.stringify({ capture, emit }) +
              ");nodeRepl.write(JSON.stringify({result:captureTeach}));",
            120_000,
          );
    await panelAt();
    h.input("press", workerPid, "macos-computer-use.teach.next");
    const result = await pending;
    assert.ok(await noPanels());
    const frames = captures(start);
    assert.equal(frames.length, 1, "one Teach request; no replay");
    const response = (
      frames[0].reply.data as {
        data: {
          status: string;
          completed: number;
          screenshot?: Record<string, unknown>;
        };
      }
    ).data;
    assert.equal(response.status, "completed");
    assert.equal(response.completed, 1);
    if (capture) {
      assert.equal(frames[0].request.capture_artifact_v1, true);
      assert.ok(
        response.screenshot?.artifact,
        "captured Teach response uses descriptor",
      );
      assert.equal(response.screenshot?.png, undefined);
      assert.equal(response.screenshot?.data, undefined);
    } else {
      assert.equal(response.screenshot, undefined);
    }
    return kind === "direct"
      ? {
          data: (result as Awaited<ReturnType<typeof h.call>>).data,
          ...result,
          wire: frames[0],
        }
      : {
          data: (result as Awaited<ReturnType<typeof h.js>>).value,
          ...result,
          wire: frames[0],
        };
  }
  try {
    for (const mode of ["inline", "file"] as const) {
      const client = await connect(mode);
      let lastFile: string | undefined;
      for (const kind of ["direct", "js"] as const) {
        for (const capture of [false, true]) {
          await h.reset();
          const before = await saved();
          const result = await runTeach(client, kind, capture);
          assert.equal(result.data.status, "completed");
          assert.equal(result.data.completed, 1);
          assert.equal(
            await saved(),
            before + 1,
            "one independent native Save effect",
          );
          assert.equal(result.isError, false);
          const files = fileFrom(result.content);
          assert.equal(result.images, capture && mode === "inline" ? 1 : 0);
          assert.equal(files.length, capture && mode === "file" ? 1 : 0);
          assert.equal(result.data.screenshot !== undefined, capture);
          if (files.length) {
            const bytes = await readFile(files[0].path);
            assert.equal(bytes.length, files[0].bytes);
            lastFile = files[0].path;
          }
          assert.doesNotMatch(
            JSON.stringify(result.data),
            /"artifact"\s*:|"png"\s*:|__mcuImageMaterialization/,
          );
          evidence.push({ mode, kind, capture, result });
        }
      }
      await h.reset();
      const quiet = await runTeach(client, "js", true, false);
      assert.equal(quiet.images, 0);
      assert.equal(fileFrom(quiet.content).length, 0);
      assert.ok(quiet.data.screenshot?.imageHandle);
      if (mode === "file") {
        assert.ok(lastFile);
        const before = await saved();
        await chmod(dirname(lastFile), 0o500);
        let failed: Awaited<ReturnType<typeof runTeach>>;
        try {
          failed = await runTeach(client, "direct", true);
        } finally {
          await chmod(dirname(lastFile), 0o700);
        }
        assert.equal(failed.isError, true);
        assert.equal(failed.data.status, "completed");
        assert.equal(failed.data.completed, 1);
        assert.equal(failed.data.requiresObservation, true);
        assert.equal(
          await saved(),
          before + 1,
          "file output failure does not replay Save",
        );
        assert.match(failed.text, /do not replay|Image delivery failed/);
        evidence.push({ mode, outputFailure: failed });
      }
    }
    report.outcome = "passed";
    return report;
  } catch (error) {
    report.error = String(error);
    throw error;
  } finally {
    await writeFile(
      resolve(directory, "evidence.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    await Promise.all(
      clients.map((client) => client.close().catch(() => undefined)),
    );
    await proxy.close();
  }
}
