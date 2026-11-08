import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { scenario1 } from "./consent-case-01-legacy-approval-state-is-retired.js";
import { scenario2 } from "./consent-case-02-scenario.js";
import { scenario3 } from "./consent-case-03-batch-uses-the-same-approval-boundary.js";
import { scenario4 } from "./consent-case-04-client-identity-and-elicitation-capability-do-not-select-policy.js";
import { scenario5 } from "./consent-case-05-privacy-view-has-no-approval-controls.js";
import { scenario6 } from "./consent-case-06-explicit-user-blocklist-still-refuses.js";
import { scenario7 } from "./consent-case-07-a-user-block-during-a-batch-also-blocks-its-final-capture.js";
import { scenario8 } from "./consent-case-08-raw-callers-cannot-create-a-second-approval-flow.js";
import { scenario9 } from "./consent-case-09-abort-hotkey-still-stops-input.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { gatewayDir as gatewayDirectory, socketPath } from "./socket-dir.js";
import {
  endFixtureProcesses,
  removeStoppedSocket,
  stageTestWorker,
} from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const directory = resolve(root, `artifacts/consent-${stamp}`);
await mkdir(directory, { recursive: true });
// This run's private worker and gateway sockets (e2e/socket-dir.ts).
export const socket = socketPath();
export const gatewayDir = gatewayDirectory();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
export const domain = "dev.novnski.macos-computer-use.worker.e2e";
export const e2eBrowsers = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/e2e-browsers",
);
export const browserRow = resolve(e2eBrowsers, `consent-${process.pid}.json`);
export const userFront = frontmostApp();

export type Check = {
  name: string;
  ok: boolean;
  details?: unknown;
  at: string;
};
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
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));

// Fixtures: one binary in several bundles; the bundle ID's last component is the role.
export const fixtureDir = resolve(root, "build/consent-fixtures");
// A fresh test consent store; the user's own domain is never touched. The suite turns app rules
// on in this test domain, so every exit path clears it and ends this checkout's fixtures: the
// finally block, an uncaught error ("exit" runs synchronously) and an interrupt.
export const deleteDomain = () => {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
};
export const cleanUp = () => {
  deleteDomain();
  endFixtureProcesses(fixtureDir);
  rmSync(browserRow, { force: true });
};
process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(130));
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
export const binary = resolve(fixtureDir, "consent-fixture");
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/ConsentFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "inherit" },
);
export const ax = resolve(fixtureDir, "ConsentAX");
execFileSync(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/ConsentAX.swift", "-o", ax],
  { cwd: root, stdio: "inherit" },
);
export type Role = {
  id: string;
  name: string;
  extra?: string;
};
export const roles: Record<string, Role> = {
  auto: {
    id: "dev.novnski.macos-computer-use.fixture.consent-auto",
    name: "Consent Auto",
  },
  plain: {
    id: "dev.novnski.macos-computer-use.consent.plain",
    name: "Consent Plain",
  },
  elicit: {
    id: "dev.novnski.macos-computer-use.consent.elicit",
    name: "Consent Elicit",
  },
  finance: {
    id: "dev.novnski.macos-computer-use.consent.finance",
    name: "Consent Finance",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string>",
  },
  // A bundle ID from the engine's default password-manager list: the Rust engine reads no
  // fixture category metadata, so only a listed ID exercises the shipped never-capture default.
  passwords: {
    id: "com.bitwarden.desktop",
    name: "Consent Passwords",
  },
  devtools: {
    id: "dev.novnski.macos-computer-use.consent.devtools",
    name: "Consent Devtools",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>",
  },
  browser: {
    id: "dev.novnski.macos-computer-use.consent.browser",
    name: "Consent Browser",
    extra:
      "<key>MacOSComputerUseE2EConsentCategory</key><string>browser</string>",
  },
  chords: {
    id: "dev.novnski.macos-computer-use.consent.chords",
    name: "Consent Chords",
    extra: "<key>LSUIElement</key><true/>",
  },
};
export const apps: Record<string, BackgroundApp> = {};
export const statePath = (role: string) =>
  resolve(directory, `fixture-${role}.json`);
export async function fixtureState(role: string) {
  return JSON.parse(await readFile(statePath(role), "utf8")) as {
    pid: number;
    presses: number;
    field: string;
    events: { type: string; key: number; flags: number }[];
    hasMainMenu: boolean;
  };
}
for (const [role, spec] of Object.entries(roles)) {
  const app = resolve(fixtureDir, `${spec.name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${spec.id}</string><key>CFBundleName</key><string>${spec.name}</string><key>CFBundleExecutable</key><string>consent-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/>${spec.extra ?? ""}</dict></plist>`,
  );
  execFileSync("cp", [binary, resolve(app, "Contents/MacOS/consent-fixture")]);
  signForTests(app);
  await rm(statePath(role), { force: true });
  apps[role] = await launchInBackground(app, [statePath(role)], async () =>
    existsSync(statePath(role)) ? (await fixtureState(role)).pid : undefined,
  );
}

deleteDomain();

// MCP clients: each one is its own server process and worker session.
export type Elicitation = {
  params: { message: string; requestedSchema: Record<string, unknown> };
  aborted: boolean;
  answered?: unknown;
};
export type ElicitHandler = (
  params: Elicitation["params"],
  signal: AbortSignal,
) => Promise<Record<string, unknown>>;
export const clients: Client[] = [];
export async function makeClient(
  name: string,
  options: {
    elicit?: ElicitHandler;
    env?: Record<string, string>;
    server?: string;
  } = {},
) {
  const elicitations: Elicitation[] = [];
  const client = new Client(
    { name, version: "1" },
    options.elicit ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  if (options.elicit) {
    const handler = options.elicit;
    client.setRequestHandler("elicitation/create", async (request, ctx) => {
      const entry: Elicitation = {
        params: request.params as Elicitation["params"],
        aborted: false,
      };
      elicitations.push(entry);
      const signal = ctx.mcpReq.signal;
      signal.addEventListener("abort", () => {
        entry.aborted = true;
      });
      const answer = await handler(entry.params, signal);
      entry.answered = answer;
      return answer as never;
    });
  }
  await client.connect(
    new StdioClientTransport({
      ...productLaunch(
        root,
        options.server?.endsWith("gateway.js") ? "gateway" : "mcp",
        {
          ...(Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ) as Record<string, string>),
          ...options.env,
        },
      ),
      stderr: "pipe",
    }),
  );
  clients.push(client);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const started = Date.now();
    const result = await client.callTool({ name: tool, arguments: args });
    let structured = result.structuredContent as
      | {
          ok: boolean;
          data?: Record<string, unknown>;
          error?: {
            code: string;
            message: string;
            details?: Record<string, unknown>;
          };
        }
      | undefined;
    const texts = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? "");
    if (!structured) {
      const json = texts.find((text) => text.startsWith("{"));
      if (json) {
        try {
          structured = JSON.parse(json);
        } catch {}
      }
    }
    return {
      ok: !result.isError,
      data: structured?.data ?? {},
      error: structured?.error,
      texts,
      ms: Date.now() - started,
    };
  };
  return { client, call, elicitations, name };
}
export async function closeClients() {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
}

export let workerPid = 0;
export function axRun(args: string[]) {
  return JSON.parse(
    execFileSync(ax, args, { encoding: "utf8", timeout: 20000 }),
  ) as Record<string, unknown>;
}
export type Window = {
  identifier: string;
  items: { identifier?: string; title?: string; value?: string }[];
};
export const windows = () =>
  (axRun(["dump", String(workerPid)]).windows as Window[]) ?? [];
export const key = (role: string) => roles[role].id;
export const legacy = {
  ConsentEnforced: true,
  ConsentAcceptElicitation: true,
  ConsentApps: {
    [key("plain")]: { decision: "always", tier: "read" },
    [key("finance")]: { decision: "deny" },
    [key("devtools")]: { decision: "always", tier: "click" },
  },
};
export async function settings(values: Record<string, unknown>) {
  const file = resolve(directory, "settings.json");
  const plist = resolve(directory, "settings.plist");
  await writeFile(
    file,
    JSON.stringify({ ...legacy, InterfaceSettings: values }),
  );
  execFileSync("plutil", ["-convert", "xml1", "-o", plist, file]);
  execFileSync("defaults", ["import", domain, plist]);
}
await settings({});
export const noElicitation: ElicitHandler = async () => ({ action: "decline" });
export let outcome = "failed";
try {
  const a = await makeClient("harness-approvals-e2e", {
    elicit: noElicitation,
    env: { MACOS_COMPUTER_USE_CONSENT_TIMEOUT_MS: "1000" },
  });
  const permissions = await a.call("macos_permissions");
  workerPid = Number(permissions.data.pid);
  check(
    "private worker is reachable and Accessibility is granted",
    workerPid > 0 && permissions.data.accessibility === true,
    permissions.data,
  );
  await step("legacy approval state is retired", async () =>
    scenario1({ a, records, check, domain }),
  );
  for (const role of ["plain", "finance", "passwords", "devtools", "browser"]) {
    await step(`${role} follows host-dispatched calls`, async () =>
      scenario2({ a, key, role, check, sleep, fixtureState }),
    );
  }
  await step("batch uses the same approval boundary", async () =>
    scenario3({ a, key, fixtureState, sleep, check }),
  );
  await step(
    "client identity and elicitation capability do not select policy",
    async () =>
      scenario4({ makeClient, noElicitation, key, check, gatewayDir }),
  );
  await step("privacy view has no approval controls", async () =>
    scenario5({ socket, sleep, windows, check, a }),
  );
  await step("capture exclusions remain independent", async () => {
    const captured = await a.call("macos_screenshot", {
      app: key("passwords"),
    });
    check(
      "password-manager capture stays excluded",
      captured.error?.code === "capture_excluded",
      captured,
    );
  });
  await step("explicit user blocklist still refuses", async () =>
    scenario6({ fixtureState, a, key, check, settings, sleep }),
  );
  await step(
    "a user block during a batch also blocks its final capture",
    async () => scenario7({ makeClient, a, key, sleep, settings, check }),
  );
  await step("raw callers cannot create a second approval flow", async () =>
    scenario8({
      check,
      a,
      get workerPid() {
        return workerPid;
      },
      set workerPid(value) {
        workerPid = value;
      },
    }),
  );
  await step("abort hotkey still stops input", async () =>
    scenario9({ axRun, records, a, check, key }),
  );
  const focus = assertUserFocusKept(userFront, "harness approvals suite");
  records.focus = focus;
  check("user foreground is kept", true, focus);
  outcome = checks.every((x) => x.ok) ? "passed" : "failed";
} catch (error) {
  check("suite (threw)", false, {
    error: error instanceof Error ? error.stack : String(error),
  });
} finally {
  await closeClients();
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(
    socket,
    () => queryWorker("permissions", socket),
    5000,
  ).catch(() => false);
  for (const app of Object.values(apps)) app.kill();
  records.endedFixtures = endFixtureProcesses(fixtureDir);
  if (existsSync(gatewayDir)) {
    try {
      execFileSync(
        productLaunch(root, "gateway", process.env).command,
        [...productLaunch(root, "gateway", process.env).args, "--stop"],
        {
          env: { ...process.env, MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir },
          stdio: "pipe",
          timeout: 5000,
        },
      );
    } catch {}
  }
  deleteDomain();
  await rm(browserRow, { force: true });
  const passed = checks.filter((entry) => entry.ok).length;
  const failed = checks.length - passed;
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, passed, failed, checks, records }, null, 2),
  );
  process.stdout.write(
    `${outcome}: ${passed} passed, ${failed} failed. ${directory}/result.json\n`,
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
