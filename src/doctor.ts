// `mcu doctor`: installation, signature, live grants, worker, browsers, gateway, clients and skill.
// Exit 0 ok, 1 degraded, 2 unreachable (docs/features/distribution.md, items 12–19).
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import {
  browserSpecs,
  detectBrowsers,
  extensionId,
  hostState,
  launcherPath,
  liveConnections,
} from "./browsers.js";
import { configuredClients } from "./clients.js";
import { gatewayDirectory, layout, stableNode } from "./layout.js";
import {
  bundleBuildId,
  NativeError,
  workerAppPath,
  workerSocket,
} from "./native.js";
import { installedSkills } from "./skills.js";
import { reachWorker, WorkerConnection } from "./worker-connection.js";

export type CheckStatus = "ok" | "warn" | "fail" | "info" | "skip";
export type Check = {
  id: string;
  title: string;
  status: CheckStatus;
  summary: string;
  detail?: Record<string, unknown>;
};
export type DoctorReport = {
  status: "ok" | "degraded" | "unreachable";
  exitCode: 0 | 1 | 2;
  checkedAt: string;
  version: string;
  checks: Check[];
};

const bundleId = "dev.novnski.macos-computer-use.worker";

function run(command: string, args: string[], timeout = 10000) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
    timedOut: result.error?.message.includes("ETIMEDOUT") ?? false,
  };
}

function plistValue(app: string, key: string): string | undefined {
  try {
    return readFileSync(resolve(app, "Contents/Info.plist"), "utf8").match(
      new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`),
    )?.[1];
  } catch {
    return undefined;
  }
}

function signature(app: string): Check {
  const verify = run("codesign", ["--verify", "--strict", app]);
  const details = run("codesign", ["-d", "--verbose=2", app]).output;
  const requirement = run("codesign", ["-d", "-r-", app])
    .output.split("\n")
    .find((line) => line.startsWith("designated =>"))
    ?.replace(/^designated => /, "");
  const authorities = [...details.matchAll(/^Authority=(.+)$/gm)].map(
    (match) => match[1],
  );
  const team = details.match(/^TeamIdentifier=(.+)$/m)?.[1];
  const adhoc =
    /^Signature=adhoc$/m.test(details) || /cdhash/.test(requirement ?? "");
  const runtime = /flags=0x[0-9a-f]*\([^)]*runtime/.test(details);
  const assess = run("spctl", ["--assess", "--type", "execute", "-vv", app]);
  const notarized = /source=Notarized Developer ID/.test(assess.output);
  const developerId = authorities.some((name) =>
    name?.startsWith("Developer ID Application:"),
  );
  const detail = {
    verify: verify.status === 0 ? "valid" : verify.output,
    authority: authorities,
    teamIdentifier: team,
    designatedRequirement: requirement,
    hardenedRuntime: runtime,
    gatekeeper: assess.status === 0 ? "accepted" : "rejected",
    gatekeeperDetail: assess.output.split("\n").slice(-2).join(" "),
    notarized,
  };
  if (verify.status !== 0)
    return {
      id: "signature",
      title: "Code signature",
      status: "fail",
      summary:
        "The worker's signature does not verify; macOS ignores its permissions.",
      detail,
    };
  if (adhoc)
    return {
      id: "signature",
      title: "Code signature",
      status: "fail",
      summary:
        "Ad-hoc signature: permissions reset with every build. Build with a certificate (MACOS_COMPUTER_USE_SIGNING_IDENTITY).",
      detail,
    };
  if (developerId && !notarized)
    return {
      id: "signature",
      title: "Code signature",
      status: "warn",
      summary: `Developer ID signed but Gatekeeper rejects it (${detail.gatekeeperDetail}).`,
      detail,
    };
  return {
    id: "signature",
    title: "Code signature",
    status: "ok",
    summary: `${authorities[0] ?? "signed"}${notarized ? ", notarized" : developerId ? "" : ", development build (not notarized)"}`,
    detail,
  };
}

function gatewayStatus(): Promise<Check> {
  const directory = gatewayDirectory();
  const socket = resolve(directory, "ipc.sock");
  const base = { id: "gateway", title: "Gateway (per-call clients)" };
  let unsafe: string | undefined;
  try {
    const info = lstatSync(directory);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077
    )
      unsafe =
        "the gateway directory is not a private (0700) directory owned by you";
  } catch {}
  if (!existsSync(socket))
    return Promise.resolve({
      ...base,
      status: unsafe ? "warn" : "info",
      summary:
        unsafe ?? "Not running; it starts on demand for gateway clients.",
      detail: { directory },
    });
  return new Promise((done) => {
    const connection = createConnection(socket);
    let buffer = "";
    const finish = (check: Check) => {
      clearTimeout(timer);
      connection.destroy();
      done(check);
    };
    const timer = setTimeout(
      () =>
        finish({
          ...base,
          status: "warn",
          summary: "The gateway socket accepted but did not answer within 2 s.",
          detail: { directory },
        }),
      2000,
    );
    connection.on("error", (error: NodeJS.ErrnoException) =>
      finish({
        ...base,
        status: unsafe ? "warn" : "info",
        summary:
          unsafe ??
          `Not running (${error.code}); a leftover socket is replaced when it starts.`,
        detail: { directory },
      }),
    );
    connection.on("connect", () => connection.write('{"op":"status"}\n'));
    connection.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, end));
        finish({
          ...base,
          status: unsafe ? "warn" : "ok",
          summary:
            unsafe ??
            `Running (pid ${reply.data?.pid}, ${reply.data?.sessions} sessions).`,
          detail: { directory, ...reply.data },
        });
      } catch {
        finish({
          ...base,
          status: "warn",
          summary: "The gateway answered with an invalid reply.",
          detail: { directory },
        });
      }
    });
  });
}

async function browsersCheck(): Promise<Check> {
  const base = { id: "browsers", title: "Browsers and extension" };
  let id: string;
  try {
    id = extensionId();
  } catch (error) {
    return {
      ...base,
      status: "warn",
      summary: error instanceof Error ? error.message : String(error),
    };
  }
  const launcher = launcherPath();
  const installed = detectBrowsers();
  const connections = await liveConnections();
  const rows = browserSpecs.flatMap((spec) => {
    const app = installed.find((item) => item.id === spec.id);
    const state = hostState(spec, launcher, id);
    if (!app && !state.present) return [];
    const broken =
      state.present &&
      (!state.valid || !state.launcherExists || !state.originMatches);
    return [
      {
        browser: spec.id,
        name: spec.name,
        installed: !!app,
        app: app?.path,
        manifest: state.present ? state.manifest : undefined,
        registered: state.present && state.valid,
        ownedByThisCopy: state.owned,
        launcher: state.path,
        launcherExists: state.launcherExists,
        originMatches: state.originMatches,
        broken,
        connected: connections.some((row) => row.browser === spec.id),
      },
    ];
  });
  const isolated = connections.filter((row) => row.isolated).length;
  const unattributed = connections.filter(
    (row) => !row.browser && !row.isolated,
  ).length;
  const connected = rows.filter((row) => row.connected).map((row) => row.name);
  const broken = rows.filter((row) => row.broken).map((row) => row.name);
  const unregistered = rows
    .filter((row) => row.installed && !row.registered)
    .map((row) => row.name);
  const detail = {
    extensionId: id,
    launcher,
    browsers: rows,
    unattributedConnections: unattributed,
    isolatedProfiles: isolated,
  };
  if (rows.length === 0)
    return {
      ...base,
      status: "skip",
      summary: "No supported Chromium browser is installed.",
      detail,
    };
  const parts = [
    connected.length || unattributed
      ? `Connected: ${[...connected, ...(unattributed ? [`${unattributed} other`] : [])].join(", ")}`
      : "Extension not connected (load it unpacked from the extension folder)",
  ];
  if (unregistered.length)
    parts.push(
      `not registered: ${unregistered.join(", ")} (mcu install-browser)`,
    );
  if (broken.length) parts.push(`broken manifest: ${broken.join(", ")}`);
  if (isolated)
    parts.push(`${isolated} isolated managed profile(s) also connected`);
  return {
    ...base,
    status: broken.length
      ? "warn"
      : connected.length || unattributed
        ? "ok"
        : "info",
    summary: `${parts.join("; ")}.`,
    detail,
  };
}

/**
 * The user's app-rules setting (docs/features/consent.md). Information either way: off means the
 * MCP client's own approval is the only permission layer, which is the default.
 */
async function consentCheck(
  connection: WorkerConnection | undefined,
): Promise<Check> {
  const base = { id: "consent", title: "App rules", status: "info" as const };
  if (!connection)
    return { ...base, summary: "Not read: no worker connection." };
  try {
    const status = await connection.request("consent", {}, 5000);
    const settings = (status.settings ?? {}) as {
      enforced?: boolean;
      promptSeconds?: number;
    };
    const count = (key: string) =>
      Array.isArray(status[key]) ? (status[key] as unknown[]).length : 0;
    const detail = {
      enforced: settings.enforced === true,
      settings,
      alwaysAllowed: count("alwaysAllowed"),
      denied: count("denied"),
      changed: count("changed"),
      pending: count("pending"),
      testMode: status.testMode === true,
    };
    return {
      ...base,
      summary:
        settings.enforced === true
          ? `On (settings.enforced true): ${detail.alwaysAllowed} always allowed, ${detail.denied} denied, ${detail.changed} with a changed tier; other apps ask the user${settings.promptSeconds ? ` (prompts wait ${settings.promptSeconds} s)` : ""}.`
          : "Off (settings.enforced false): the MCP client's own approval is the only permission layer. The user can turn rules on in Apps in the menu-bar item.",
      detail,
    };
  } catch (error) {
    return {
      ...base,
      summary:
        error instanceof NativeError && error.code === "unknown_method"
          ? "This worker build does not report app rules."
          : `Could not read app rules: ${error instanceof Error ? error.message : error}`,
    };
  }
}

async function clientsCheck(): Promise<Check> {
  const rows = await configuredClients();
  const configured = rows.filter((row) => row.configured);
  const stale = configured.filter(
    (row) =>
      typeof row.command === "string" &&
      row.command.startsWith("/") &&
      !existsSync(row.command),
  );
  return {
    id: "clients",
    title: "MCP clients",
    status: stale.length ? "warn" : "info",
    summary: configured.length
      ? `Configured in ${configured.map((row) => row.client).join(", ")}${stale.length ? `; missing command for ${stale.map((row) => row.client).join(", ")}` : ""}.`
      : "No client lists macos-computer-use yet (mcu install-client <client>).",
    detail: { clients: rows },
  };
}

async function skillCheck(): Promise<Check> {
  const rows = await installedSkills();
  const installed = rows.filter((row) => row.installed);
  return {
    id: "skill",
    title: "Agent skill",
    status: "info",
    summary: installed.length
      ? installed
          .map((row) => `${row.target}${row.current ? "" : " (outdated)"}`)
          .join(", ")
      : "Not installed (mcu install-skill).",
    detail: { skills: rows },
  };
}

export async function doctor(
  options: { launch?: boolean; passive?: boolean } = {},
): Promise<DoctorReport> {
  const checks: Check[] = [];
  const where = layout();
  let unreachable = false;
  let node: Check;
  try {
    const choice = stableNode();
    node = {
      id: "node",
      title: "Node for MCP clients",
      status: "ok",
      summary: `${choice.version} at ${choice.path} (${choice.source})`,
      detail: choice,
    };
  } catch (error) {
    node = {
      id: "node",
      title: "Node for MCP clients",
      status: "fail",
      summary: error instanceof Error ? error.message : String(error),
    };
  }
  checks.push({
    id: "runtime",
    title: "MCP runtime",
    status: existsSync(where.server) ? "ok" : "fail",
    summary: existsSync(where.server)
      ? `${where.version} (${where.kind}) at ${where.root}`
      : `${where.server} is missing; run bun run build.`,
    detail: { ...where, runningUnder: process.version },
  });
  checks.push(node);

  const app = workerAppPath();
  const appExists = existsSync(
    resolve(app, "Contents/MacOS/macos-computer-use-worker"),
  );
  const appBuild = appExists ? await bundleBuildId(app) : undefined;
  if (!appExists) {
    unreachable = true;
    checks.push({
      id: "app",
      title: "Worker app",
      status: "fail",
      summary: `No worker app at ${app}. Install it (bun run install:local, or the release app).`,
      detail: { path: app },
    });
  } else {
    const identifier = plistValue(app, "CFBundleIdentifier");
    const version = plistValue(app, "CFBundleShortVersionString");
    const archs = run("lipo", [
      "-archs",
      resolve(app, "Contents/MacOS/macos-computer-use-worker"),
    ]).output;
    checks.push({
      id: "app",
      title: "Worker app",
      status: identifier === bundleId ? "ok" : "fail",
      summary:
        identifier === bundleId
          ? `${app} · ${version} · build ${appBuild ?? "unknown"} · ${archs}`
          : `${app} is not the worker (${identifier}).`,
      detail: {
        path: app,
        overridden: !!process.env.MACOS_COMPUTER_USE_APP_PATH,
        bundleId: identifier,
        version,
        buildId: appBuild,
        architectures: archs.split(" ").filter(Boolean),
      },
    });
    checks.push(signature(app));
  }

  const reach = await reachWorker(options.launch !== false && appExists);
  if (!reach.reachable) {
    unreachable = true;
    checks.push({
      id: "worker",
      title: "Worker",
      status: "fail",
      summary: `Not reachable at ${workerSocket()}: ${reach.message}`,
      detail: {
        socket: workerSocket(),
        code: reach.code,
        launched: reach.launched,
      },
    });
    for (const [id, title] of [
      ["accessibility", "Accessibility"],
      ["screen_recording", "Screen Recording"],
      ["consent", "App rules"],
    ])
      checks.push({
        id,
        title,
        status: "skip",
        summary: "Worker not reachable.",
      });
  } else {
    const status = reach.status;
    const outdated = appBuild && status.buildId !== appBuild;
    checks.push({
      id: "worker",
      title: "Worker",
      status: outdated ? "warn" : "ok",
      summary: `${reach.launched ? "Launched" : "Running"}: pid ${status.pid}, build ${status.buildId}${outdated ? ` (the app on disk is build ${appBuild}; the running worker is replaced when idle)` : ""}.`,
      detail: {
        socket: workerSocket(),
        pid: status.pid,
        buildId: status.buildId,
        bundlePath: status.bundlePath,
        launched: reach.launched,
      },
    });
    let connection: WorkerConnection | undefined;
    try {
      connection = await WorkerConnection.connect();
    } catch {}
    // Accessibility: the live trust flag, then a real read of another process.
    // An E2E worker can pretend both grants are missing (native/TestSimulation.swift); say so.
    const simulated =
      status.testSimulation === "missing_grants"
        ? " [simulated by the worker's test-only flag]"
        : "";
    if (status.accessibility !== true)
      checks.push({
        id: "accessibility",
        title: "Accessibility",
        status: "fail",
        summary: `Not allowed for macOS Computer Use Worker. Open the worker app (setup) or System Settings > Privacy & Security > Accessibility.${simulated}`,
        detail: { trusted: false, simulated: !!simulated },
      });
    else if (options.passive || !connection)
      checks.push({
        id: "accessibility",
        title: "Accessibility",
        status: "ok",
        summary: "Allowed (live trust check; AX read skipped).",
        detail: { trusted: true },
      });
    else
      checks.push(
        await connection.request("dock_items", {}, 5000).then(
          (result): Check => {
            const items = (result.items as unknown[] | undefined)?.length ?? 0;
            return {
              id: "accessibility",
              title: "Accessibility",
              status: result.running === false || items > 0 ? "ok" : "warn",
              summary:
                result.running === false
                  ? "Allowed (the Dock is not running, so no AX read was possible)."
                  : items > 0
                    ? `Allowed; read ${items} Dock items through Accessibility.`
                    : "Allowed, but the Dock exposed no items to Accessibility.",
              detail: { trusted: true, dockItems: items },
            };
          },
          (error): Check => ({
            id: "accessibility",
            title: "Accessibility",
            status: "fail",
            summary: `Allowed, but a real AX read failed: ${error instanceof NativeError ? `${error.code}: ` : ""}${error instanceof Error ? error.message : error}`,
            detail: { trusted: true },
          }),
        ),
      );
    // Screen Recording: never capture without the stored grant (that would show macOS's prompt).
    if (status.screenRecording !== true)
      checks.push({
        id: "screen_recording",
        title: "Screen Recording",
        status: "fail",
        summary: `Not allowed. Open the worker app (setup) or System Settings > Privacy & Security > Screen & System Audio Recording. No capture was attempted.${simulated}`,
        detail: {
          stored: false,
          captureAttempted: false,
          simulated: !!simulated,
        },
      });
    else if (options.passive || !connection)
      checks.push({
        id: "screen_recording",
        title: "Screen Recording",
        status: status.screenRecordingUsable === true ? "ok" : "warn",
        summary:
          status.screenRecordingUsable === true
            ? "Allowed; the last capture succeeded (live check skipped)."
            : "Allowed in Settings; no successful capture recorded yet (live check skipped).",
        detail: {
          stored: true,
          screenCapture: status.screenCapture,
          captureAttempted: false,
        },
      });
    else
      checks.push(
        await connection
          .request("permissions", { recheckScreenCapture: true }, 10000)
          .then(
            (result): Check => {
              const capture = result.screenCapture as
                | { state?: string; lastOutcome?: string; detail?: string }
                | undefined;
              const state = capture?.state;
              return {
                id: "screen_recording",
                title: "Screen Recording",
                status: state === "ok" ? "ok" : "fail",
                summary:
                  state === "ok"
                    ? "Allowed; a 2×2-pixel ScreenCaptureKit capture succeeded."
                    : state === "declined"
                      ? "Allowed in Settings, but macOS is waiting for the user to confirm capture (or it was declined). Answer the macOS prompt, then run doctor again."
                      : `Allowed in Settings, but the capture check did not succeed (${capture?.lastOutcome ?? "no answer"}).`,
                detail: {
                  stored: true,
                  screenCapture: capture,
                  captureAttempted: true,
                },
              };
            },
            (error): Check => ({
              id: "screen_recording",
              title: "Screen Recording",
              status: "fail",
              summary: `The capture check failed: ${error instanceof Error ? error.message : error}`,
              detail: { stored: true, captureAttempted: true },
            }),
          ),
      );
    checks.push(await consentCheck(connection));
    connection?.close();
  }

  checks.push(await browsersCheck());
  checks.push(await gatewayStatus());
  checks.push(await clientsCheck());
  checks.push(await skillCheck());
  const degraded = checks.some(
    (check) => check.status === "fail" || check.status === "warn",
  );
  const status = unreachable ? "unreachable" : degraded ? "degraded" : "ok";
  return {
    status,
    exitCode: status === "unreachable" ? 2 : status === "degraded" ? 1 : 0,
    checkedAt: new Date().toISOString(),
    version: where.version,
    checks,
  };
}

const marks: Record<CheckStatus, string> = {
  ok: "✓",
  warn: "!",
  fail: "✗",
  info: "·",
  skip: "-",
};

export function formatDoctor(report: DoctorReport): string {
  const width = Math.max(...report.checks.map((check) => check.title.length));
  return [
    ...report.checks.map(
      (check) =>
        `${marks[check.status]} ${check.title.padEnd(width)}  ${check.summary}`,
    ),
    "",
    `Status: ${report.status} (exit ${report.exitCode})`,
  ].join("\n");
}
