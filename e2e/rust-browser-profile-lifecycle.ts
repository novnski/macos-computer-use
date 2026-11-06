// VM-only owner-crash sweep with actual isolated Chrome. Never touches a user profile.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { eventually, processEnv } from "./rust-action-settle-helpers";
import { cellJson, resultText } from "./rust-js-connection";
export async function verifyBrowserOwnerCrash(
  root: string,
  env: Record<string, string>,
  registry: string,
  isolatedRoot: string,
  foreignProbe?: (id: string) => Promise<void>,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  const server = async () => {
    const client = new Client({
      name: "browser-profile-owner-e2e",
      version: "1",
    });
    const transport = new StdioClientTransport({
      command: resolve(root, "dist/mcu-server"),
      env: { ...processEnv(), ...env },
      stderr: "pipe",
    });
    await client.connect(transport);
    return client;
  };
  const launch = async (client: Client) => {
    const result = await client.callTool(
      {
        name: "js",
        arguments: {
          code: "var isolated=await cua.getBrowser({isolated:true}); nodeRepl.write(JSON.stringify({id:isolated.id}));",
          timeout_ms: 30000,
        },
      },
      { timeout: 40000 },
    );
    assert.notEqual(result.isError, true, resultText(result));
    const { id } = cellJson(result);
    for (const name of await readdir(registry)) {
      // The crashed browser's host removes its own record at any moment during this scan.
      const entry = JSON.parse(
        await readFile(resolve(registry, name), "utf8").catch(() => "{}"),
      );
      if (entry.id !== id) continue;
      const profile = entry.isolated?.profile;
      assert(
        typeof profile === "string" && profile.startsWith(`${isolatedRoot}/`),
      );
      const marker = JSON.parse(
        await readFile(
          resolve(profile, "macos-computer-use-isolated.json"),
          "utf8",
        ),
      );
      return {
        id,
        profile,
        owner: marker.owner as number,
        chrome: marker.chrome as number,
      };
    }
    throw new Error("isolated endpoint absent");
  };
  let first: Client | undefined, second: Client | undefined;
  try {
    first = await server();
    const crashed = await launch(first);
    await foreignProbe?.(crashed.id);
    assert(
      Number.isSafeInteger(crashed.owner) &&
        crashed.owner > 0 &&
        crashed.owner !== process.pid,
    );
    process.kill(crashed.owner, "SIGKILL");
    await first.close().catch(() => {});
    first = undefined;
    assert(
      existsSync(crashed.profile),
      "profile remains immediately after abrupt owner exit",
    );
    second = await server();
    const replacement = await launch(second);
    assert.notEqual(replacement.profile, crashed.profile);
    await eventually(
      async () => !existsSync(crashed.profile),
      Boolean,
      "dead-owner profile swept before new launch",
    );
    await second.callTool({ name: "js_reset", arguments: {} });
    await eventually(
      async () => !existsSync(replacement.profile),
      Boolean,
      "replacement profile removed after reset",
    );
    return { crashed, replacement, swept: true };
  } finally {
    await first?.close().catch(() => {});
    await second?.close().catch(() => {});
  }
}
