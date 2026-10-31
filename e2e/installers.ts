// Client, skill and browser installers through the real `mcu` binary, in a temporary HOME:
//   bun e2e/installers.ts   (run under the shared E2E lock; needs `bun run build` first)
// Every client config, skill folder, native-host manifest and launcher is written below a fresh
// temporary HOME with fake browser bundles; the user's real files are hashed before and after and
// must not change (~/.claude.json is only checked for stray backups: Claude Code rewrites it itself).
// Writes artifacts/installers-<time>/result.json and copies of the written files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { phase1 } from "./installers-phase-01.js";
import { phase2 } from "./installers-phase-02.js";
import { phase3 } from "./installers-phase-03.js";
import { phase4 } from "./installers-phase-04.js";

export const root = resolve(import.meta.dir, "..");
export const cli =
  productRuntime() === "rust"
    ? productLaunch(root, "cli").command
    : resolve(root, "dist/cli.js");
assert.ok(existsSync(cli), "Run bun run build");
export const directory = resolve(
  root,
  `artifacts/installers-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
export const home = realpathSync(await mkdtemp(resolve(tmpdir(), "mcu-home-")));
export const apps = resolve(home, "Applications-fixture");
export const realHome = homedir();
export const started = Date.now();

export const checks: { check: string; passed: boolean; detail?: unknown }[] =
  [];
export function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}

export type Run = {
  exit: number;
  json: Record<string, unknown>;
  stderr: string;
};
export async function mcu(
  args: string[],
  env: Record<string, string> = {},
): Promise<Run> {
  const selected = productLaunch(root, "cli", {
    PATH: process.env.PATH ?? "",
    HOME: home,
    MACOS_COMPUTER_USE_BROWSER_APP_DIRS: apps,
    ...env,
  });
  const child = Bun.spawn(
    [selected.command, ...selected.args, ...args, "--json"],
    {
      cwd: root,
      env: selected.env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exit = await child.exited;
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out);
  } catch {
    json = { unparsed: out };
  }
  return { exit, json, stderr: err };
}
export const data = (run: Run) => run.json.data as Record<string, unknown>;
export const errorCode = (run: Run) =>
  (run.json.error as { code?: string } | undefined)?.code;
export const sha = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
export const fileHash = async (path: string) =>
  readFile(path).then(sha, () => "absent");
export const inHome = (path: unknown) =>
  typeof path === "string" && path.startsWith(`${home}/`);

// ------------------------------------------------------------- the user's real files
export const realFiles = [
  ".codex/config.toml",
  ".cursor/mcp.json",
  ".gemini/settings.json",
  ".config/opencode/opencode.json",
  "Library/Application Support/Code/User/mcp.json",
  "Library/Application Support/Claude/claude_desktop_config.json",
  ".claude/skills/macos-computer-use/SKILL.md",
  ".codex/skills/macos-computer-use/SKILL.md",
  "Library/Application Support/macOS Computer Use MCP/browser-setup.json",
  "Library/Application Support/macOS Computer Use MCP/native-hosts.json",
  ...[
    "Google/Chrome",
    "net.imput.helium",
    "Arc/User Data",
    "Microsoft Edge",
    "BraveSoftware/Brave-Browser",
    "Vivaldi",
    "com.operasoftware.Opera",
  ].map(
    (dir) =>
      `Library/Application Support/${dir}/NativeMessagingHosts/dev.novnski.macos_computer_use.json`,
  ),
].map((path) => resolve(realHome, path));
export const realBefore = Object.fromEntries(
  await Promise.all(
    realFiles.map(async (path) => [path, await fileHash(path)]),
  ),
);
export const realBackupDirs = [
  realHome,
  ...realFiles.map((path) => dirname(path)),
].filter((path, index, all) => all.indexOf(path) === index);
export const strayBackups = () =>
  realBackupDirs.flatMap((dir) => {
    try {
      return readdirSync(dir)
        .filter(
          (name) => name.includes(".mcu-backup-") || name.includes(".mcu-tmp"),
        )
        .map((name) => resolve(dir, name));
    } catch {
      return [];
    }
  });
export const backupsBefore = new Set(strayBackups());

// ------------------------------------------------------------- fake browser bundles
export async function fakeApp(name: string, bundleId: string) {
  const contents = resolve(apps, `${name}.app/Contents`);
  await mkdir(contents, { recursive: true });
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string></dict></plist>\n`,
  );
}
await fakeApp("Google Chrome", "com.google.Chrome");
await fakeApp("Arc", "company.thebrowser.Browser");
await fakeApp("Helium", "net.imput.helium");
await fakeApp("Microsoft Edge", "com.microsoft.edgemac");
// A bundle with a known name but another identity must not be detected.
await fakeApp("Brave Browser", "com.example.not-brave");

export const clients = [
  "claude",
  "claude-desktop",
  "codex",
  "cursor",
  "gemini",
  "opencode",
  "vscode",
] as const;
export const configPath: Record<(typeof clients)[number], string> = {
  claude: resolve(home, ".claude.json"),
  "claude-desktop": resolve(
    home,
    "Library/Application Support/Claude/claude_desktop_config.json",
  ),
  codex: resolve(home, ".codex/config.toml"),
  cursor: resolve(home, ".cursor/mcp.json"),
  gemini: resolve(home, ".gemini/settings.json"),
  opencode: resolve(home, ".config/opencode/opencode.json"),
  vscode: resolve(home, "Library/Application Support/Code/User/mcp.json"),
};
export const server = resolve(root, "dist/server.js");
export const gateway = resolve(root, "dist/gateway.js");

/** The launch command of our entry as each client stores it. */
export async function entryOf(client: (typeof clients)[number]): Promise<{
  command?: string;
  args?: string[];
  raw: unknown;
}> {
  const text = await readFile(configPath[client], "utf8");
  if (client === "codex") {
    const parsed = Bun.TOML.parse(text) as {
      mcp_servers?: Record<string, { command?: string; args?: string[] }>;
    };
    const entry = parsed.mcp_servers?.["macos-computer-use"];
    return { command: entry?.command, args: entry?.args, raw: entry };
  }
  const parsed = JSON.parse(text);
  const container =
    client === "opencode"
      ? parsed.mcp
      : client === "vscode"
        ? parsed.servers
        : parsed.mcpServers;
  const entry = container?.["macos-computer-use"];
  if (client === "opencode")
    return {
      command: entry?.command?.[0],
      args: entry?.command?.slice(1),
      raw: entry,
    };
  return { command: entry?.command, args: entry?.args, raw: entry };
}

try {
  const { packaged } = await phase1({
    clients,
    mcu,
    check,
    data,
    configPath,
    entryOf,
    inHome,
    server,
    fileHash,
    gateway,
    sha,
    directory,
    home,
  });
  const { skillSource, claudeSkill, skillsAgain } = await phase2({
    configPath,
    mcu,
    packaged,
    check,
    errorCode,
    clients,
    entryOf,
    server,
    data,
    home,
    root,
  });
  let { host, reader, received, deadline } = await phase3({
    check,
    data,
    skillsAgain,
    claudeSkill,
    mcu,
    skillSource,
    home,
    errorCode,
    root,
    directory,
  });
  await phase4({
    deadline,
    reader,
    get received() {
      return received;
    },
    set received(value) {
      received = value;
    },
    host,
    check,
  });
} finally {
  // ------------------------------------------------------------- the user's files are untouched
  const realAfter = Object.fromEntries(
    await Promise.all(
      realFiles.map(async (path) => [path, await fileHash(path)]),
    ),
  );
  const changed = realFiles.filter(
    (path) => realBefore[path] !== realAfter[path],
  );
  const newBackups = strayBackups().filter((path) => !backupsBefore.has(path));
  check(
    "no real config, skill or manifest changed; no backup or temp file appeared in the real HOME",
    changed.length === 0 && newBackups.length === 0,
    {
      changed,
      newBackups,
    },
  );
  await rm(home, { recursive: true, force: true });
}

export const failed = checks.filter((item) => !item.passed);
export const result = {
  suite: "installers",
  startedAt: new Date(started).toISOString(),
  durationMs: Date.now() - started,
  temporaryHome: home,
  passed: checks.length - failed.length,
  failed: failed.length,
  checks,
};
await writeFile(
  resolve(directory, "result.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);
console.error(
  `${result.passed}/${checks.length} passed · ${directory}/result.json`,
);
if (failed.length) process.exitCode = 1;
