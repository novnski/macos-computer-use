import { phase1 } from "./structured-actions-phase-01.js";
import { phase2 } from "./structured-actions-phase-02.js";
import {
  alive,
  deleteDomain,
  domain,
  firstKey,
  folderId,
  gone,
  helperProcesses,
  noHelpers,
  outputOf,
  scriptValue,
  sdef,
  sleep,
  waitForPid,
} from "./structured-actions-support.js";

export {
  alive,
  deleteDomain,
  domain,
  firstKey,
  folderId,
  gone,
  helperProcesses,
  noHelpers,
  outputOf,
  scriptValue,
  sdef,
  sleep,
  waitForPid,
};

import type {
  AxItem,
  AxWindow,
  CallResult,
  Check,
  Role,
} from "./structured-actions-support.js";

export type { AxItem, AxWindow, CallResult, Check, Role };

// Structured app actions: Shortcuts, AppleScript/JXA and App Intents discovery
// (docs/features/structured-actions.md). Never shows a system prompt and never runs the user's
// shortcuts or scripts against their apps:
// - the real `shortcuts` CLI is used only to list and to refuse an unknown name (worker A);
// - runs, inputs, outputs, timeouts and cancellation use a fixture CLI that a test worker on a
//   private socket accepts (worker B, `--e2e-shortcuts-cli`);
// - scripts target fixture apps built and signed here. Apple Events to them need an Automation
//   approval the Scripts helper never got, so they must be refused without a prompt; a screen
//   watcher (e2e/prompt-watch.ts) proves no permission, security or Gatekeeper window appeared.
// App rules are off by default (docs/features/consent.md): runs need no consent answer. The last
// step turns the rules on through the test worker's invisible Apps view and checks that scripts
// then follow their target app's rules, without any visible prompt.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import {
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const directory = resolve(root, `artifacts/structured-actions-${stamp}`);
await mkdir(directory, { recursive: true });
export const sockets = mkdtempSync(resolve(tmpdir(), "mcu-structured-"));
export const socketA = resolve(sockets, "a.sock");
export const socketB = resolve(sockets, "b.sock");
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
delete process.env.MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI;

export const userFront = frontmostApp();

export const checks: Check[] = [];
export const records: Record<string, unknown> = {};
export function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
export async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}

// ---------------------------------------------------------------- fixtures
export const fixtureDir = resolve(root, "build/structured-fixtures");
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
export const binary = resolve(fixtureDir, "consent-fixture");
export const swiftc = (args: string[]) =>
  execFileSync("xcrun", ["swiftc", "-swift-version", "5", ...args], {
    cwd: root,
    stdio: "inherit",
  });
swiftc(["-framework", "AppKit", "e2e/ConsentFixture.swift", "-o", binary]);
export const ax = resolve(fixtureDir, "ConsentAX");
swiftc(["e2e/ConsentAX.swift", "-o", ax]);
signForTests(ax);

// A static dictionary: AppleScript reads its terms from the file and never asks the running app.

export const roles: Record<string, Role> = {
  scripted: {
    id: "dev.novnski.macos-computer-use.fixture.structured",
    name: "Structured Fixture",
    scriptable: true,
  },
  finance: {
    id: "dev.novnski.macos-computer-use.consent.scripting-finance",
    name: "Structured Finance",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string>",
  },
  devtools: {
    id: "dev.novnski.macos-computer-use.consent.scripting-devtools",
    name: "Structured Devtools",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>",
  },
};
export const apps: Record<string, BackgroundApp> = {};
export const statePath = (role: string) =>
  resolve(directory, `fixture-${role}.json`);
for (const [role, spec] of Object.entries(roles)) {
  const app = resolve(fixtureDir, `${spec.name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  const scripting = spec.scriptable
    ? "<key>NSAppleScriptEnabled</key><true/><key>OSAScriptingDefinition</key><string>Structured.sdef</string>"
    : "";
  if (spec.scriptable) {
    await mkdir(resolve(app, "Contents/Resources"), { recursive: true });
    await writeFile(resolve(app, "Contents/Resources/Structured.sdef"), sdef);
  }
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${spec.id}</string><key>CFBundleName</key><string>${spec.name}</string><key>CFBundleExecutable</key><string>consent-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/>${scripting}${spec.extra ?? ""}</dict></plist>`,
  );
  execFileSync("cp", [binary, resolve(app, "Contents/MacOS/consent-fixture")]);
  signForTests(app);
  await rm(statePath(role), { force: true });
  apps[role] = await launchInBackground(app, [statePath(role)], async () =>
    existsSync(statePath(role))
      ? (JSON.parse(await readFile(statePath(role), "utf8")) as { pid: number })
          .pid
      : undefined,
  );
}
export const scripted = roles.scripted;

// The fixture `shortcuts` CLI. Every invocation is logged; run IDs map to behaviors.
export const fakeCli = resolve(directory, "fake-shortcuts");
export const fakeLog = resolve(directory, "fake-shortcuts.log");
export const ids = {
  echo: "AAAAAAAA-0000-4000-8000-000000000001",
  sleep: "AAAAAAAA-0000-4000-8000-000000000002",
  fail: "AAAAAAAA-0000-4000-8000-000000000003",
  big: "AAAAAAAA-0000-4000-8000-000000000004",
  binary: "AAAAAAAA-0000-4000-8000-000000000005",
  twinA: "AAAAAAAA-0000-4000-8000-000000000006",
  twinB: "AAAAAAAA-0000-4000-8000-000000000007",
  parens: "AAAAAAAA-0000-4000-8000-000000000008",
  slow: "AAAAAAAA-0000-4000-8000-00000000000A",
};

await writeFile(
  fakeCli,
  `#!/bin/sh
# Fixture standing in for /usr/bin/shortcuts (docs/features/structured-actions.md, item 31).
here="$(dirname "$0")"
echo "$*" >> "$here/fake-shortcuts.log"
case "$1" in
list)
  if [ "$2" = "--folders" ]; then echo "MCU Fixture Folder (${folderId})"; exit 0; fi
  if [ "$2" = "--folder-name" ]; then
    if [ "$3" = "${folderId}" ]; then echo "MCU Echo (${ids.echo})"; fi
    exit 0
  fi
  echo "MCU Echo (${ids.echo})"
  echo "MCU Sleep (${ids.sleep})"
  echo "MCU Fail (${ids.fail})"
  echo "MCU Big (${ids.big})"
  echo "MCU Binary (${ids.binary})"
  echo "MCU Twin (${ids.twinA})"
  echo "MCU Twin (${ids.twinB})"
  echo "Name (with) parens (${ids.parens})"
  echo "MCU Slow (${ids.slow})"
  exit 0;;
run)
  id="$2"; shift 2
  output=""; previous=""
  for argument in "$@"; do
    if [ "$previous" = "--output-path" ]; then output="$argument"; fi
    previous="$argument"
  done
  case "$id" in
  ${ids.echo})
    printf 'echo:' > "$output"
    previous=""
    for argument in "$@"; do
      if [ "$previous" = "--input-path" ]; then cat "$argument" >> "$output"; fi
      previous="$argument"
    done
    exit 0;;
  ${ids.sleep}|${ids.slow})
    echo $$ > "$here/sleep-$id.pid"
    exec sleep 600;;
  ${ids.fail}) echo "Error: the fixture shortcut failed on purpose" >&2; exit 1;;
  ${ids.big}) head -c 3000000 /dev/zero | tr '\\000' 'a' > "$output"; exit 0;;
  ${ids.binary}) printf '\\211PNG\\r\\n\\032\\n\\000\\000\\377\\376' > "$output"; exit 0;;
  *) echo "Error: The operation couldn’t be completed. Couldn’t find shortcut" >&2; exit 1;;
  esac;;
esac
exit 64
`,
);
chmodSync(fakeCli, 0o755);
export const fakeRuns = (id: string) =>
  existsSync(fakeLog)
    ? readFileSync(fakeLog, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(`run ${id}`)).length
    : 0;

// A fresh test consent store; the user's own domain is never touched.

deleteDomain();

// ---------------------------------------------------------------- clients

export const clients: Client[] = [];
export async function makeClient(name: string, env: Record<string, string>) {
  const client = new Client({ name, version: "1" }, {});
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", {
        ...(Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ) as Record<string, string>),
        ...env,
      }),
      stderr: "pipe",
    }),
  );
  clients.push(client);
  const call = async (
    tool: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<CallResult> => {
    const started = Date.now();
    const result = await client.callTool(
      { name: tool, arguments: args },
      signal ? { signal } : undefined,
    );
    const structured = result.structuredContent as
      | {
          ok: boolean;
          data?: Record<string, unknown>;
          error?: CallResult["error"];
        }
      | undefined;
    const texts = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? "");
    return {
      ok: !result.isError,
      data: structured?.data ?? {},
      error: structured?.error,
      texts,
      ms: Date.now() - started,
    };
  };
  return { client, call, name };
}
export const envA = { MACOS_COMPUTER_USE_SOCKET_PATH: socketA };
export const envB = {
  MACOS_COMPUTER_USE_SOCKET_PATH: socketB,
  MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI: fakeCli,
};

// ---------------------------------------------------------------- the worker's own windows

export function axRun(args: string[]) {
  try {
    return JSON.parse(
      execFileSync(ax, args, { encoding: "utf8", timeout: 20000 }),
    ) as Record<string, unknown>;
  } catch (error) {
    const output = (error as { stdout?: string }).stdout;
    return output
      ? (JSON.parse(output) as Record<string, unknown>)
      : { ok: false, error: String(error) };
  }
}
export const consentPrompts = (pid: number) =>
  ((axRun(["dump", String(pid)]).windows as AxWindow[]) ?? []).filter(
    (window) => window.identifier.startsWith("consent-prompt-"),
  );

// ---------------------------------------------------------------- system prompt watch
export const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
  "dev.novnski.macos-computer-use.scripts",
]);

export let outcome = "failed";
export let workerPidB = 0;
export let appsViewOpenedAt = 0;
try {
  const { b } = await phase1({
    makeClient,
    envA,
    check,
    step,
    records,
    scripted,
    envB,
    get workerPidB() {
      return workerPidB;
    },
    set workerPidB(value) {
      workerPidB = value;
    },
    ids,
    fakeRuns,
    consentPrompts,
    directory,
    apps,
    roles,
  });
  await phase2({
    step,
    scripted,
    b,
    check,
    records,
    get appsViewOpenedAt() {
      return appsViewOpenedAt;
    },
    set appsViewOpenedAt(value) {
      appsViewOpenedAt = value;
    },
    socketB,
    roles,
    consentPrompts,
    get workerPidB() {
      return workerPidB;
    },
    set workerPidB(value) {
      workerPidB = value;
    },
    userFront,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    checks,
  });
} catch (error) {
  check("suite (threw)", false, {
    error: error instanceof Error ? error.stack : String(error),
  });
} finally {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  for (const socket of [socketA, socketB]) {
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
    await removeStoppedSocket(
      socket,
      () => queryWorker("permissions", socket),
      5000,
    ).catch(() => false);
  }
  for (const app of Object.values(apps)) app.kill();
  deleteDomain();
  await rm(sockets, { recursive: true, force: true });
  const seen = await watch.stop();
  records.promptWatch = seen;
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
    seen.prompts.length === 0,
    seen.prompts,
  );
  // The final step deliberately opens the test worker's capture-privacy view. It remains
  // transparent and click-through; do not exempt windows belonging to any other process.
  const unexpected = seen.setupWindows.filter(
    (window) =>
      !(
        appsViewOpenedAt &&
        Date.parse(window.at) >= appsViewOpenedAt &&
        window.pid === workerPidB &&
        window.width === 700
      ),
  );
  check(
    "no worker setup window (other than the invisible test Apps view) and no Scripts helper window appeared",
    unexpected.length === 0 &&
      !seen.otherWindows.some(
        (window) =>
          window.bundleId === "dev.novnski.macos-computer-use.scripts",
      ),
    { setup: seen.setupWindows, other: seen.otherWindows },
  );
  if (checks.some((entry) => !entry.ok)) outcome = "failed";
  const passed = checks.filter((entry) => entry.ok).length;
  const failed = checks.length - passed;
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, passed, failed, checks, records }, null, 2),
  );
  process.stdout.write(
    `${outcome}: ${passed} passed, ${failed} failed; ${directory}\n`,
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
