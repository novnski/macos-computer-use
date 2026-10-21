// Subprocess E2E of the actual suite's setup/cleanup failure finalization. VM guard lives in caller.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { BackgroundApp, FrontmostApp } from "./focus-guard.js";
import { stageMenuFixture } from "./rust-menu-probes.js";
import { signForTests } from "./sign.js";

export async function prepareMenuFixture(options: {
  root: string;
  artifact: string;
  fixtureDirectory: string;
  fixtureBinary: string;
  injector: string;
  bundleId: string;
  phase: (phase: "setup" | "compile") => void;
}) {
  const {
    root,
    artifact,
    fixtureDirectory,
    fixtureBinary,
    injector,
    bundleId,
  } = options;
  await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
  const privateDirectory = resolve(artifact, "private");
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  await chmod(privateDirectory, 0o700);
  const source = await stageMenuFixture(root, artifact);
  options.phase("compile");
  for (const [input, output] of [
    [source, fixtureBinary],
    ["e2e/ExternalInput.swift", injector],
  ]) {
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-framework",
        "AppKit",
        "-DMCU_RUST_MENU_PROBES",
        input,
        "-o",
        output,
      ],
      { cwd: root, stdio: "pipe" },
    );
  }
  options.phase("setup");
  await writeFile(
    resolve(fixtureDirectory, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>AX Actions Fixture</string><key>CFBundleExecutable</key><string>ax-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(fixtureDirectory);
  signForTests(injector);
}

export type MenuCleanupError = { phase: string; error: string };
async function deadline<T>(work: Promise<T>, label: string, timeout = 5_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} exceeded deadline`)),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function cleanupMenuSuite(options: {
  client: Client;
  app?: ChildProcessWithoutNullStreams;
  fixture?: BackgroundApp;
  userFront: FrontmostApp;
  failureProbe?: string;
}) {
  const errors: MenuCleanupError[] = [];
  const cleanup = async (
    phase: string,
    work: () => unknown | Promise<unknown>,
  ) => {
    try {
      await work();
    } catch (error) {
      errors.push({
        phase,
        error:
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error),
      });
    }
  };
  await cleanup("client-close", () =>
    deadline(options.client.close(), "client close"),
  );
  await cleanup("host-stop", async () => {
    const app = options.app;
    if (!app || app.exitCode !== null || app.signalCode !== null) return;
    const exited = new Promise<void>((resolveExit) =>
      app.once("exit", () => resolveExit()),
    );
    app.kill("SIGTERM");
    try {
      await deadline(exited, "menu host cleanup");
    } catch (error) {
      app.kill("SIGKILL");
      await deadline(exited, "menu host forced cleanup", 2_000);
      throw error;
    }
  });
  await cleanup("fixture-stop", async () => {
    const fixture = options.fixture;
    if (!fixture) return;
    fixture.kill();
    try {
      await deadline(fixture.exited, "menu fixture cleanup");
    } catch (error) {
      try {
        process.kill(fixture.pid, "SIGKILL");
      } catch (killError) {
        if ((killError as NodeJS.ErrnoException).code !== "ESRCH")
          throw killError;
      }
      await deadline(fixture.exited, "menu fixture forced cleanup", 2_000);
      throw error;
    }
  });
  await cleanup("foreground-restore", () => {
    if (options.userFront.bundleId)
      execFileSync("open", ["-b", options.userFront.bundleId], {
        timeout: 5_000,
      });
  });
  await cleanup("injected-cleanup", () => {
    if (options.failureProbe === "cleanup")
      throw new Error("deliberate menu cleanup failure");
  });
  return errors;
}

export async function verifyMenuFailureArtifacts(
  root: string,
  artifact: string,
) {
  const evidence: Record<string, unknown>[] = [];
  for (const phase of ["compile", "setup", "cleanup"]) {
    const directory = resolve(artifact, `failure-${phase}`);
    const child = spawn(
      process.execPath,
      [
        "e2e/rust-menus.ts",
        "--failure-artifact-probe",
        phase,
        "--out",
        directory,
      ],
      { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    let exit: number | null;
    try {
      exit = await new Promise<number | null>((resolveExit, reject) => {
        child.once("error", reject);
        child.once("close", resolveExit);
      });
    } finally {
      clearTimeout(timer);
    }
    await writeFile(resolve(artifact, `failure-${phase}.log`), stdout + stderr);
    assert.notEqual(exit, 0, `${phase} probe must fail`);
    const result = JSON.parse(
      await readFile(resolve(directory, "result.json"), "utf8"),
    );
    assert.equal(result.outcome, "failed");
    assert.equal(result.failurePhase, phase);
    assert.equal(result.fixtureStarted, false);
    assert.equal(result.hostStarted, false);
    assert.equal(result.socketRemoved, true);
    if (phase === "compile") {
      const diagnostics = await readFile(
        resolve(directory, "failure-stderr.log"),
        "utf8",
      );
      assert.ok(diagnostics.length > 0, "retain actual compiler diagnostics");
    }
    if (phase === "cleanup") assert.ok(result.cleanupErrors.length > 0);
    evidence.push({ phase, exit, directory, result });
  }
  return evidence;
}
