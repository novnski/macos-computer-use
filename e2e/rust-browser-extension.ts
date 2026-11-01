import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type BrowserContext, chromium } from "playwright-core";
import { productAppPath } from "../scripts/product-entrypoints.js";
import { chromeForTesting, nativeHostManifest } from "./browser-harness";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
  "real extension coverage requires an actual E2E VM",
);

const root = resolve(import.meta.dir, "..");
const extensionPath = resolve(
  productAppPath(root, {
    ...process.env,
    MACOS_COMPUTER_USE_E2E_RUNTIME: "rust",
  }),
  "Contents/Resources/mcp/extension",
);
const artifact = resolve(
  root,
  `artifacts/rust-browser-extension-${Date.now()}`,
);
const privateDirectory = resolve(artifact, "private");
const registryDirectory = resolve(privateDirectory, "registry");
const profile = resolve(artifact, "profile");
const trace = resolve(privateDirectory, "trace.jsonl");
const task = "rust-extension-e2e";
const canary = "private-real-extension-canary";
const records: { name: string; outcome: string }[] = [];
await mkdir(registryDirectory, { recursive: true, mode: 0o700 });
await mkdir(resolve(profile, "NativeMessagingHosts"), { recursive: true });
await chmod(privateDirectory, 0o700);

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const launcher = resolve(artifact, "rust-native-host");
await writeFile(
  launcher,
  `#!/bin/sh
export MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR=${quote(registryDirectory)}
export MACOS_COMPUTER_USE_TRACE_FILE=${quote(trace)}
export MACOS_COMPUTER_USE_LOG_STDERR=0
export MACOS_COMPUTER_USE_ISOLATED_PROFILE=${quote(profile)}
export MACOS_COMPUTER_USE_ISOLATED_TASK=${quote(task)}
exec ${quote(resolve(root, "dist/mcu-browser-host"))} "$@"
`,
);
await chmod(launcher, 0o700);
const manifest = await nativeHostManifest(root);
await writeFile(
  resolve(profile, "NativeMessagingHosts/dev.novnski.macos_computer_use.json"),
  JSON.stringify({ ...manifest, path: launcher }),
);

async function probe() {
  const child = spawn(
    resolve(root, "dist/mcu-browser-probe"),
    ["extension", task],
    {
      env: {
        ...process.env,
        MACOS_COMPUTER_USE_BROWSER_REGISTRY_DIR: registryDirectory,
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => {
    stdout += data;
  });
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  try {
    const [exit] = await once(child, "exit", {
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(exit, 0, `Rust extension probe completed: ${stderr}`);
    return JSON.parse(stdout) as {
      outcome: string;
      tabCount: number;
      scoped: boolean;
      versionMetadata: boolean;
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
}

async function waitFor(check: () => Promise<boolean>, message: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(message);
}

let context: BrowserContext | undefined;
let outcome = "failed";
let failure: unknown;
let cleanup = "failed";
try {
  const executable = await chromeForTesting();
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: executable,
    viewport: null,
    args: [
      "--use-mock-keychain",
      "--password-store=basic",
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
  const extensionId = new URL(worker.url()).host;
  assert.equal(
    `chrome-extension://${extensionId}/`,
    manifest.allowed_origins[0],
  );
  const setup = await context.newPage();
  await setup.goto(`chrome-extension://${extensionId}/setup.html`);
  await setup
    .getByText("Connected to your Mac", { exact: true })
    .waitFor({ timeout: 15_000 });
  await setup.screenshot({ path: resolve(artifact, "connected.png") });
  await setup.close();
  const tab = await context.newPage();
  await tab.goto(`data:text/html,<title>${canary}</title>`);
  records.push({ name: "real-chrome-extension-rust-host", outcome: "passed" });

  const processList = execFileSync("/bin/ps", ["-axo", "command="], {
    encoding: "utf8",
  });
  const browserCommand = processList
    .split("\n")
    .find((line) => line.includes(executable) && line.includes(profile));
  assert.ok(browserCommand, "isolated Chrome for Testing process is running");
  for (const flag of [
    "--use-mock-keychain",
    "--password-store=basic",
    "--disable-extensions-except=",
    "--load-extension=",
  ])
    assert.ok(browserCommand.includes(flag), `Chrome process includes ${flag}`);
  records.push({
    name: "chrome-safe-isolated-launch-flags",
    outcome: "passed",
  });

  const result = await probe();
  assert.deepEqual(
    {
      outcome: result.outcome,
      scoped: result.scoped,
      versionMetadata: result.versionMetadata,
    },
    { outcome: "passed", scoped: true, versionMetadata: true },
  );
  assert.ok(result.tabCount > 0);
  records.push({
    name: "rust-caller-real-extension-metadata",
    outcome: "passed",
  });
  outcome = "passed";
} catch (error) {
  failure = error;
} finally {
  try {
    await context?.close();
    context = undefined;
    await waitFor(
      async () =>
        !(await readdir(registryDirectory)).some((name) =>
          name.endsWith(".json"),
        ),
      "Rust host registry record survived Chrome shutdown",
    );
    await waitFor(
      async () =>
        readFile(`${trace}.terminal.jsonl`, "utf8").then(
          (text) => text.includes('"reason":"clean"'),
          () => false,
        ),
      "Rust host did not retain a clean terminal record",
    );
    const telemetry = `${await readFile(trace, "utf8")}
${await readFile(`${trace}.terminal.jsonl`, "utf8")}`;
    assert.match(telemetry, /browser_host_ready/);
    assert.match(telemetry, /browser_host_stopped/);
    for (const value of [canary, task, profile, "MacOSComputerUse.listTabs"])
      assert.ok(
        !telemetry.includes(value),
        "telemetry excludes extension payloads",
      );
    records.push({
      name: "clean-shutdown-registry-and-telemetry",
      outcome: "passed",
    });
    cleanup = "passed";
  } catch (error) {
    failure ??= error;
    outcome = "failed";
  }
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        outcome,
        records,
        contract: "BrowserTransport-v1",
        fixture: "real-chrome-extension",
        vmOnly: true,
        cleanup,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, scenarios: records.length, artifact }));
}
if (failure) throw failure;
