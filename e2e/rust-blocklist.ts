// Rust explicit Blocked Apps E2E. Runs only in the SSD-backed test VM. It imports one isolated
// defaults domain, proves the fixture is refused without AX data, removes the user block and waits
// for the one-second read cache to refresh, then proves the same live server can observe it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { migrationProbeEnvironment } from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-blocklist-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const traceFile = resolve(privateDirectory, "trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const settingsPlist = resolve(privateDirectory, "settings.plist");
const fixtureDirectory = resolve(artifact, "Batch Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
// This identifier is intentionally absent from the production lists. The harmless fixture declares
// the standard finance category so the E2E proves the bundle-metadata fallback.
const bundleId = "dev.novnski.macos-computer-use.category-finance";
const settingsDomain = `dev.novnski.macos-computer-use.worker.rust-blocklist-${process.pid}-${Date.now()}`;
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/BatchFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSApplicationCategoryType</key><string>public.app-category.finance</string></dict></plist>`,
);
signForTests(fixtureDirectory);
await writeFile(
  settingsPlist,
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>InterfaceSettings</key><dict><key>blockedApps</key><array><dict><key>key</key><string>${bundleId}</string><key>name</key><string>Batch Fixture</string></dict></array></dict></dict></plist>`,
);
execFileSync("defaults", ["import", settingsDomain, settingsPlist]);

type FixtureState = { pid: number; active: boolean };
type Observation = {
  app: { pid: number; active: boolean };
  elements: unknown[];
};
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const clearSettings = () => {
  try {
    execFileSync("defaults", ["delete", settingsDomain], { stdio: "ignore" });
  } catch {}
};

const userFront = frontmostApp();
const client = new Client({ name: "rust-blocklist-e2e", version: "1" });
let fixture: BackgroundApp | undefined;
let blockedRefusal = "";
let allowedObservation!: Observation;
let categoryRefusal = "";
let finalObservation!: Observation;
let stderr = "";
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
  );
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: settingsDomain,
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-blocklist-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-blocklist",
      MACOS_COMPUTER_USE_TASK_ID: "explicit-blocked-app",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await client.connect(transport);
  const observe = () =>
    client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 50, max_depth: 8 },
      },
      { timeout: 30_000 },
    );

  const blocked = await observe();
  blockedRefusal =
    blocked.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(blocked.isError, true, blockedRefusal);
  assert.match(blockedRefusal, /consent_denied/);
  assert.match(blockedRefusal, /Blocked Apps/);

  clearSettings();
  const deadline = Date.now() + 5_000;
  let last = blocked;
  while (Date.now() < deadline) {
    last = await observe();
    if (last.isError !== true) break;
    assert.match(
      last.content.find((item) => item.type === "text")?.text ?? "",
      /consent_denied/,
    );
    await Bun.sleep(100);
  }
  const allowedText =
    last.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(last.isError, false, allowedText);
  allowedObservation = rustObservation<Observation>(last);
  assert.equal(allowedObservation.app.pid, fixture.pid);
  assert.equal(allowedObservation.app.active, false);
  assert.ok(allowedObservation.elements.length > 0);

  // Reuse the isolated domain to enable the finance category. The same live server must pick the
  // setting up through its one-second cache, then allow the fixture again after the user setting is removed.
  await writeFile(
    settingsPlist,
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>InterfaceSettings</key><dict><key>blockFinance</key><true/></dict></dict></plist>`,
  );
  execFileSync("defaults", ["import", settingsDomain, settingsPlist]);
  const categoryDeadline = Date.now() + 5_000;
  let category = last;
  while (Date.now() < categoryDeadline) {
    category = await observe();
    if (category.isError === true) break;
    await Bun.sleep(100);
  }
  categoryRefusal =
    category.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(category.isError, true, categoryRefusal);
  assert.match(categoryRefusal, /consent_denied/);

  clearSettings();
  const finalDeadline = Date.now() + 5_000;
  let final = category;
  while (Date.now() < finalDeadline) {
    final = await observe();
    if (final.isError !== true) break;
    await Bun.sleep(100);
  }
  const finalText =
    final.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(final.isError, false, finalText);
  finalObservation = rustObservation<Observation>(final);
  assert.equal(finalObservation.app.pid, fixture.pid);
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "Rust explicit app blocklist");
} finally {
  await client.close().catch(() => {});
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  clearSettings();
}

const trace = (await readFile(traceFile, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const observeSpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    (event.fields as Record<string, unknown>)?.operation === "engine.observe",
);
assert.ok(
  observeSpans.some(
    (event) =>
      (event.fields as Record<string, unknown>)?.outcome === "refused" &&
      (event.fields as Record<string, unknown>)?.errorCode ===
        "user_blocked_refused" &&
      (event.fields as Record<string, unknown>)?.elements === undefined,
  ),
  "blocked read emits no element count",
);
assert.ok(
  observeSpans.some(
    (event) =>
      (event.fields as Record<string, unknown>)?.outcome === "success" &&
      Number((event.fields as Record<string, unknown>)?.elements) > 0,
  ),
  "cache refresh allows a fresh bounded read",
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      fixturePid: fixture?.pid,
      settingsDomain,
      blockedRefusal,
      allowedObservation,
      categoryRefusal,
      finalObservation,
      fixture: await readState(),
      observeSpans: observeSpans.length,
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
assert.equal(stderr, "", `Rust server stderr was not quiet: ${stderr}`);
console.log(`rust blocklist passed: ${artifact}`);
