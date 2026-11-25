// Real connected stdio E2E, invoked by rust-production after the app-owned engine is ready.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { publicReleaseCatalog } from "./public-release-catalog.js";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { resultText } from "./rust-js-connection.js";

export async function verifyProductionCatalog(
  root: string,
  socket: string,
  appPid: number,
  evidencePath: string,
  fixtureState: () => Promise<{ count: number; name: string }>,
) {
  assert.equal(
    process.env.MACOS_COMPUTER_USE_E2E_VM,
    "1",
    "VM-only production E2E",
  );
  const clients: Client[] = [];
  const records: unknown[] = [];
  const expected = await publicReleaseCatalog(root);
  const expectedNames = expected.map((tool) => String(tool.name)).sort();
  const open = async (
    name: string,
    profile = "full",
    overrides: Record<string, string> = {},
  ) => {
    const client = new Client({ name, version: "1" });
    const transport = new StdioClientTransport({
      command: resolve(root, "dist/mcu-server"),
      stderr: "pipe",
      env: {
        ...processEnv(),
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
        MACOS_COMPUTER_USE_TOOL_PROFILE: profile,
        MACOS_COMPUTER_USE_GATEWAY_DIR: resolve(
          dirname(evidencePath),
          "gateway",
        ),
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "auto",
        MACOS_COMPUTER_USE_IMAGE_OUTPUT: "auto",
        ...overrides,
      },
    });
    clients.push(client);
    await client.connect(transport);
    return client;
  };
  let imagePath: string | undefined;
  let failure: unknown;
  try {
    const discovered = Bun.spawnSync(
      [resolve(root, "dist/mcu-server"), "--catalog"],
      {
        env: {
          ...processEnv(),
          MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
          MACOS_COMPUTER_USE_ENGINE_SOCKET: "/does-not-exist/catalog-only",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    assert.equal(discovered.exitCode, 0, discovered.stderr.toString());
    const discoveredTools = JSON.parse(discovered.stdout.toString()).tools as {
      name: string;
    }[];
    assert.deepEqual(
      discoveredTools.map((tool) => tool.name).sort(),
      expectedNames,
    );
    const direct = await open("claude-code");
    const catalog = await direct.listTools();
    assert.deepEqual(
      catalog.tools.map((tool) => tool.name).sort(),
      expectedNames,
    );
    for (const tool of catalog.tools) {
      const declared = expected.find((row) => row.name === tool.name);
      assert.ok(declared, `unexpected production tool ${tool.name}`);
      assert.deepEqual(
        tool.inputSchema,
        declared.inputSchema,
        `${tool.name} input compatibility`,
      );
      assert.deepEqual(
        tool.annotations,
        declared.annotations,
        `${tool.name} annotation compatibility`,
      );
      assert.deepEqual(
        tool.outputSchema,
        declared.outputSchema,
        `${tool.name} output schema compatibility`,
      );
      assert.doesNotMatch(tool.name, /^mcu_/);
    }
    records.push({ scenario: "complete-public-schema", tools: catalog.tools });
    const call = async (
      client: Client,
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const result = await client.callTool(
        { name, arguments: args },
        { timeout: 60000 },
      );
      records.push({ name, result });
      return result;
    };
    const invalid = await call(direct, "macos_observe", {});
    assert.equal(invalid.isError, true);
    assert.match(resultText(invalid), /invalid_input/);
    const codex = await open("codex-mcp-client");
    assert.ok(
      (await codex.listTools()).tools.every(
        (row) => row.outputSchema === undefined,
      ),
    );
    const observed = await call(codex, "macos_observe", {
      app: String(appPid),
      format: "json",
    });
    assert.notEqual(observed.isError, true);
    assert.equal(observed.structuredContent, undefined);
    const observation = JSON.parse(resultText(observed)).data;
    assert.ok(observation.observationId);
    assert.ok(observation.elements.length);
    const field = observation.elements.find(
      (element: { role: string }) => element.role === "AXTextField",
    );
    assert.ok(field?.elementId, "fixture text field");
    const set = await call(codex, "macos_set_value", {
      observationId: observation.observationId,
      elementId: field.elementId,
      text: "Rust native value",
    });
    assert.notEqual(set.isError, true, resultText(set));
    await eventually(
      fixtureState,
      (state) => state.name === "Rust native value",
      "native text readback",
    );
    const before = (await fixtureState()).count;
    for (const increment of [1, 2]) {
      const found = await call(codex, "macos_find", {
        app: String(appPid),
        role: "button",
        title: "Increment",
        format: "json",
      });
      assert.notEqual(found.isError, true, resultText(found));
      const { observationId, matches } = JSON.parse(resultText(found)).data;
      assert.equal(matches.length, 1, "unique fixture increment button");
      const click = await call(codex, "macos_click", {
        observationId,
        elementId: matches[0].elementId,
      });
      assert.notEqual(click.isError, true, resultText(click));
      await eventually(
        fixtureState,
        (state) => state.count === before + increment,
        "native click readback",
      );
    }
    const image = await call(codex, "macos_screenshot", {
      app: String(appPid),
      maxLongEdge: 512,
    });
    assert.notEqual(image.isError, true, resultText(image));
    assert.ok(image.content.some((row) => row.type === "image"));
    assert.equal(image.structuredContent, undefined);
    const inline = image.content.find((row) => row.type === "image");
    assert.ok(inline && inline.type === "image");
    await writeFile(
      resolve(dirname(evidencePath), "production-inline.png"),
      Buffer.from(inline.data, "base64"),
    );
    const executor = await open("executor via macos-computer-use-gateway");
    const filed = await call(executor, "macos_screenshot", {
      app: String(appPid),
      maxLongEdge: 512,
    });
    assert.notEqual(filed.isError, true, resultText(filed));
    assert.ok(filed.content.every((row) => row.type !== "image"));
    for (const block of filed.content) {
      if (block.type !== "text") continue;
      try {
        const value = JSON.parse(block.text);
        if (value.imageFile) imagePath = value.imageFile.path;
      } catch {}
    }
    assert.ok(imagePath, "gateway result names a real private image file");
    assert.equal((await stat(imagePath)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(imagePath))).mode & 0o777, 0o700);
    assert.ok((await readFile(imagePath)).length > 0);
    await executor.close();
    await eventually(
      async () => !existsSync(imagePath ?? ""),
      Boolean,
      "production image files released on disconnect",
    );
    assert.equal(
      existsSync(imagePath),
      false,
      "disconnect cleans this session's image files",
    );
  } catch (error) {
    failure = error;
  } finally {
    for (const client of clients) await client.close().catch(() => {});
  }
  await writeFile(
    evidencePath,
    `${JSON.stringify({ outcome: failure ? "failed" : "passed", failure: failure ? String(failure) : undefined, records }, null, 2)}\n`,
  );
  if (failure) throw failure;
}
