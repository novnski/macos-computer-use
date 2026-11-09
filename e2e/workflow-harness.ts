// Shared setup for e2e/workflows.ts and e2e/teach.ts: the WorkflowsFixture app, a private signed
// worker daemon, the real MCP server over stdio and the external-process input helper.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const fixtureBundle = "dev.novnski.macos-computer-use.fixture.workflows";

// biome-ignore lint/suspicious/noExplicitAny: tool results are dynamic JSON read by assertions.
export type Json = any;
export type Result = {
  ok: boolean;
  data: Record<string, Json>;
  error?: { code: string; message: string };
  text: string;
  images: number;
  isError: boolean;
  content: Awaited<ReturnType<Client["callTool"]>>["content"];
  ms: number;
};
export type CaseRecord = {
  name: string;
  status: "passed" | "failed" | "blocked" | "skipped";
  ms: number;
  details?: unknown;
  error?: string;
};

export async function setup(label: string) {
  const dir = resolve(
    root,
    `artifacts/${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  );
  await mkdir(dir, { recursive: true });
  const only = process.argv
    .find((item) => item.startsWith("--only="))
    ?.slice(7);
  const workflowDir = resolve(dir, "workflows");
  const env = {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
    MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE: "app",
    MACOS_COMPUTER_USE_WORKFLOW_DIR: workflowDir,
  } as Record<string, string>;
  // Fixture bundle and input helper, compiled from this checkout.
  const fixtureRoot = resolve(root, "build/workflows-fixture");
  const contents = resolve(fixtureRoot, "WorkflowsFixture.app/Contents");
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/WorkflowsFixture.swift",
      "-o",
      resolve(contents, "MacOS/workflows-fixture"),
    ],
    { cwd: root, stdio: "pipe" },
  );
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${fixtureBundle}</string><key>CFBundleName</key><string>Workflow Fixture</string><key>CFBundleExecutable</key><string>workflows-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  const helper = resolve(dir, "input");
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/WorkflowInput.swift",
      "-o",
      helper,
    ],
    { cwd: root, stdio: "pipe" },
  );
  const cases: CaseRecord[] = [];
  const clients: Client[] = [];
  const pids: number[] = [];

  async function connect(name: string) {
    const client = new Client({ name, version: "0.1.0" });
    await client.connect(
      new StdioClientTransport({
        ...productLaunch(root, "mcp", env),
        stderr: "pipe",
      }),
    );
    clients.push(client);
    return client;
  }
  async function call(
    client: Client,
    name: string,
    args: Record<string, unknown> = {},
    timeout = 180000,
  ): Promise<Result> {
    const started = Date.now();
    const result = await client.callTool(
      { name, arguments: args },
      { timeout },
    );
    const structured = result.structuredContent as
      | { ok: boolean; data?: Record<string, Json>; error?: Result["error"] }
      | undefined;
    const content = result.content as { type: string; text?: string }[];
    const text = content
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    return {
      ok: structured?.ok ?? !result.isError,
      data: structured?.data ?? {},
      error:
        structured?.error ??
        (result.isError ? { code: "tool_error", message: text } : undefined),
      text,
      images: content.filter((item) => item.type === "image").length,
      isError: result.isError === true,
      content: result.content,
      ms: Date.now() - started,
    };
  }
  /** Runs a js cell; returns the JSON it wrote with nodeRepl.write(JSON.stringify({result})). */
  async function js(client: Client, code: string, timeoutMs = 120000) {
    const result = await call(
      client,
      "js",
      { code, timeout_ms: timeoutMs },
      timeoutMs + 30000,
    );
    const marker = result.text.lastIndexOf('{"result"');
    if (marker < 0) {
      const text = result.text;
      const detail =
        text.length <= 3000
          ? text
          : `${text.slice(0, 1500)}\n…\n${text.slice(-1500)}`;
      throw new Error(`js cell wrote no result: ${detail}`);
    }
    const parsed = JSON.parse(result.text.slice(marker).split("\n")[0]) as {
      result: Json;
    };
    return {
      value: parsed.result,
      text: result.text,
      ms: result.ms,
      images: result.images,
      isError: result.isError,
      content: result.content,
    };
  }
  function input(...args: (string | number)[]): Json {
    const output = spawnSync(helper, args.map(String), {
      encoding: "utf8",
      timeout: 20000,
    });
    try {
      return JSON.parse(output.stdout);
    } catch {
      return {
        error: output.stderr || output.stdout || `exit ${output.status}`,
      };
    }
  }
  const state = resolve(dir, "fixture.json");
  let sequence = 0;
  async function command(...parts: (string | number)[]) {
    const temporary = resolve(dir, `tmp-${++sequence}`);
    await writeFile(temporary, parts.join("\t"));
    await rename(temporary, `${state}.cmd.${sequence}`);
  }
  const readState = async (): Promise<Json> =>
    JSON.parse(await readFile(state, "utf8"));
  async function until<T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    timeoutMs = 8000,
  ): Promise<T> {
    const end = Date.now() + timeoutMs;
    let value = await read();
    while (!done(value) && Date.now() < end) {
      await Bun.sleep(50);
      value = await read().catch(() => value);
    }
    return value;
  }
  async function launchFixture() {
    execFileSync("open", [
      "-g",
      "-n",
      resolve(fixtureRoot, "WorkflowsFixture.app"),
      "--args",
      state,
    ]);
    const current = await until(
      () => readState().catch(() => ({}) as Json),
      (value) => Boolean(value?.pid),
      15000,
    );
    if (!current?.pid) throw new Error("fixture did not start");
    pids.push(current.pid);
    return current.pid as number;
  }
  /** Sets a layout mode and waits until the fixture rebuilt its window. */
  async function layout(mode: string) {
    const before = (await readState()).events.length;
    await command("layout", mode);
    await until(
      readState,
      (value) => value.mode === mode && value.events.length > before,
    );
    await Bun.sleep(150);
  }
  async function reset() {
    const before = (await readState()).events.length;
    await command("reset");
    await until(readState, (value) => value.events.length > before);
  }
  async function run(name: string, body: () => Promise<unknown>) {
    const started = Date.now();
    if (only && !name.includes(only)) {
      cases.push({ name, status: "skipped", ms: 0 });
      return;
    }
    try {
      const details = (await body()) as
        | { skipped?: string; blocked?: string }
        | undefined;
      const status = details?.skipped
        ? "skipped"
        : details?.blocked
          ? "blocked"
          : "passed";
      cases.push({ name, status, ms: Date.now() - started, details });
      console.log(
        `${status === "passed" ? "ok" : status.toUpperCase()} ${name}`,
      );
    } catch (error) {
      cases.push({
        name,
        status: "failed",
        ms: Date.now() - started,
        error:
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error),
      });
      console.log(
        `FAILED ${name}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  async function finish(extra: Record<string, unknown> = {}) {
    await command("quit").catch(() => {});
    for (const id of pids) {
      try {
        const line = execFileSync("ps", ["-p", String(id), "-o", "command="], {
          encoding: "utf8",
        });
        if (line.includes(fixtureRoot)) process.kill(id, "SIGTERM");
      } catch {}
    }
    for (const client of clients) {
      await call(client, "turn_ended").catch(() => {});
      await client.close().catch(() => {});
    }
    try {
      const { queryWorker } = await import("../src/native.js");
      await queryWorker("shutdown_if_idle", env.MACOS_COMPUTER_USE_SOCKET_PATH);
    } catch (error) {
      cases.push({
        name: "daemon shutdown",
        status: "failed",
        ms: 0,
        error: String(error),
      });
    }
    const counts = {
      passed: cases.filter((item) => item.status === "passed").length,
      failed: cases.filter((item) => item.status === "failed").length,
      blocked: cases.filter((item) => item.status === "blocked").length,
      skipped: cases.filter((item) => item.status === "skipped").length,
    };
    const outcome = counts.failed
      ? "failed"
      : counts.blocked
        ? "passed_with_blocked"
        : only
          ? "partial"
          : "passed";
    await writeFile(
      resolve(dir, "result.json"),
      JSON.stringify({ outcome, counts, ...extra, cases }, null, 2),
    );
    console.log(
      JSON.stringify({
        outcome,
        counts,
        artifact: resolve(dir, "result.json"),
      }),
    );
    process.exit(outcome === "failed" ? 1 : 0);
  }
  return {
    dir,
    env,
    workflowDir,
    cases,
    connect,
    call,
    js,
    input,
    command,
    readState,
    until,
    launchFixture,
    layout,
    reset,
    run,
    finish,
  };
}
