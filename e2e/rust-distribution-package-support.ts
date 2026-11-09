// Shared by the package suite: the literal oracle, and real product subprocesses and transports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const helper = "Contents/Helpers/macOS Computer Use Scripts.app";
export const extension = "Contents/Resources/mcp/extension";
export const requiredFiles = [
  "Contents/Info.plist",
  "Contents/MacOS/macos-computer-use-worker",
  "Contents/MacOS/mcu",
  "Contents/MacOS/mcu-browser-host",
  "Contents/MacOS/mcu-gateway",
  "Contents/MacOS/mcu-server",
  "Contents/MacOS/mcu-substitution-guard",
  `${helper}/Contents/Info.plist`,
  `${helper}/Contents/MacOS/macos-computer-use-scripts`,
  `${helper}/Contents/_CodeSignature/CodeResources`,
  "Contents/Resources/AppIcon.icns",
  "Contents/Resources/Assets.car",
  `${extension}/background.js`,
  `${extension}/icon128.png`,
  `${extension}/icon16.png`,
  `${extension}/icon32.png`,
  `${extension}/manifest.json`,
  `${extension}/setup.html`,
  `${extension}/setup.js`,
  "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
  "Contents/Resources/rust-build-manifest.json",
  "Contents/_CodeSignature/CodeResources",
];
export const executables = requiredFiles.filter((path) =>
  /\/MacOS\/[^/]+$/.test(path),
);
export const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export async function walk(
  app: string,
  directory = app,
  rows = new Map<string, { sha256: string; mode: number }>(),
) {
  for (const name of (await readdir(directory)).sort()) {
    const path = resolve(directory, name);
    const metadata = await lstat(path);
    if (metadata.isDirectory()) await walk(app, path, rows);
    else {
      assert.ok(metadata.isFile(), `Non-regular shipped file ${path}`);
      rows.set(relative(app, path), {
        sha256: sha256(await readFile(path)),
        mode: metadata.mode & 0o777,
      });
    }
  }
  return rows;
}
export function packageHarness(
  work: string,
  home: string,
  transcript: unknown[],
) {
  const productEnv = (app?: string): Record<string, string> => ({
    // No PATH to Node or Bun, and no variable that names a product root.
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: work,
    MACOS_COMPUTER_USE_ENGINE_SOCKET: resolve(work, "engine.sock"),
    MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(work, "activity"),
    MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: `dev.novnski.macos-computer-use.package.${process.pid}`,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_BROWSER_APP_DIRS: resolve(work, "BrowserApps"),
    ...(app ? { MACOS_COMPUTER_USE_WORKER_APP: app } : {}),
  });
  type Reply = {
    exit: number;
    data: Record<string, never> & {
      runtime: string;
      root: string;
      executable: string;
      buildId: string;
      sourceBuildId: string;
      installed: string;
      launcher: string;
      extensionId: string;
      results: { id?: string; path: string; action: string }[];
      elements: { title?: string }[];
      checks: { id: string; status: string }[];
      ready: boolean;
      path: string;
    };
    error?: { code?: string; message?: string };
  };
  async function mcu(
    executable: string,
    args: string[],
    expected: number | null = 0,
    app?: string,
  ) {
    const child = Bun.spawn([executable, ...args, "--json"], {
      cwd: work,
      env: productEnv(app),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const result = JSON.parse(stdout);
    transcript.push({ args, exit, result, stderr });
    if (expected !== null)
      assert.equal(exit, expected, `${args.join(" ")}: ${stdout} ${stderr}`);
    return { exit, data: result.data, error: result.error } as Reply;
  }
  function runtimeProcesses() {
    return execFileSync("/bin/ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line.includes(work));
  }
  function assertNoScriptRuntime() {
    const processes = runtimeProcesses();
    assert.ok(
      !processes.some((line) => /(^|\/|\s)(node|bun|swift)(\s|$)/.test(line)),
      `A product process needs a script runtime: ${processes.join("\n")}`,
    );
    return processes;
  }
  async function mcpRoundTrip(executable: string, mode: "mcp" | "gateway") {
    const client = new Client({ name: "package-e2e", version: "1" });
    const transport = new StdioClientTransport({
      command: executable,
      args: [mode],
      // js is parked: the packaged default no longer lists it, the full profile still does.
      env: { ...productEnv(), MACOS_COMPUTER_USE_TOOL_PROFILE: "full" },
      cwd: work,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (data) => {
      stderr += data;
    });
    await client.connect(transport).catch((error) => {
      throw new Error(
        `${mode} did not start: ${error}; stderr: ${stderr.slice(-2000)}`,
      );
    });
    try {
      const { tools } = await client.listTools();
      assert.ok(
        tools.some((tool) => tool.name === "js"),
        `${mode} lists js`,
      );
      // The gateway has no implicit session; a direct server is its own.
      const session =
        mode === "gateway"
          ? {
              session_id: JSON.parse(
                (
                  (await client.callTool({
                    name: "session_open",
                    arguments: {},
                  })) as { content: { text: string }[] }
                ).content[0]?.text as string,
              ).session_id as string,
            }
          : {};
      const call = (code: string) =>
        client.callTool(
          { name: "js", arguments: { ...session, code, timeout_ms: 20000 } },
          { timeout: 60000 },
        );
      const stored = await call("globalThis.packageMarker = 41");
      assert.notEqual(stored.isError, true, JSON.stringify(stored));
      const read = JSON.stringify(
        await call('nodeRepl.write("value-" + (globalThis.packageMarker + 1))'),
      );
      assert.ok(read.includes("value-42"), read);
      await client.callTool({ name: "js_reset", arguments: session });
      assert.ok(
        JSON.stringify(
          await call(
            'nodeRepl.write("after-" + typeof globalThis.packageMarker)',
          ),
        ).includes("after-undefined"),
        "js_reset clears state in the packaged runtime",
      );
      assertNoScriptRuntime();
    } finally {
      await client.close();
      // The shared daemon outlives this client, and would keep running from the old root.
      if (mode === "gateway") {
        const stop = Bun.spawn([executable, "gateway", "--stop"], {
          cwd: work,
          env: productEnv(),
          stdout: "ignore",
          stderr: "ignore",
        });
        await stop.exited;
      }
    }
  }
  async function hostHello(launcher: string, extensionId: string) {
    const native = Bun.spawn([launcher], {
      env: productEnv(),
      cwd: work,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const hello = Buffer.from(
      JSON.stringify({
        type: "hello",
        instanceId: "rust-distribution-package",
        protocolVersion: 1,
        browserPid: process.pid,
        extensionId,
      }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32LE(hello.length);
    native.stdin.write(header);
    native.stdin.write(hello);
    native.stdin.end();
    const bytes = Buffer.from(await new Response(native.stdout).arrayBuffer());
    await native.exited;
    assert.ok(bytes.length > 4, "native host answered");
    return JSON.parse(bytes.subarray(4, 4 + bytes.readUInt32LE(0)).toString());
  }
  return { mcu, mcpRoundTrip, hostHello, runtimeProcesses };
}
