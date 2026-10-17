// Client, skill and browser installers through the real `mcu` binary, in a temporary HOME:
//   bun e2e/installers.ts   (run under the shared E2E lock; needs `bun run build` first)
// Every client config, skill folder, native-host manifest and launcher is written below a fresh
// temporary HOME with fake browser bundles; the user's real files are hashed before and after and
// must not change (~/.claude.json is only checked for stray backups: Claude Code rewrites it itself).
// Writes artifacts/installers-<time>/result.json and copies of the written files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { socketPath } from "./socket-dir.js";

const root = resolve(import.meta.dir, "..");
const cli = resolve(root, "dist/cli.js");
assert.ok(existsSync(cli), "Run bun run build");
const directory = resolve(
  root,
  `artifacts/installers-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(directory, { recursive: true });
const home = realpathSync(await mkdtemp(resolve(tmpdir(), "mcu-home-")));
const apps = resolve(home, "Applications-fixture");
const realHome = homedir();
const started = Date.now();

const checks: { check: string; passed: boolean; detail?: unknown }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({
    check: name,
    passed,
    ...(detail === undefined ? {} : { detail }),
  });
  console.error(`${passed ? "✓" : "✗"} ${name}`);
}

type Run = { exit: number; json: Record<string, unknown>; stderr: string };
async function mcu(
  args: string[],
  env: Record<string, string> = {},
): Promise<Run> {
  const child = Bun.spawn(["node", cli, ...args, "--json"], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      MACOS_COMPUTER_USE_BROWSER_APP_DIRS: apps,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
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
const data = (run: Run) => run.json.data as Record<string, unknown>;
const errorCode = (run: Run) =>
  (run.json.error as { code?: string } | undefined)?.code;
const sha = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
const fileHash = async (path: string) =>
  readFile(path).then(sha, () => "absent");
const inHome = (path: unknown) =>
  typeof path === "string" && path.startsWith(`${home}/`);

// ------------------------------------------------------------- the user's real files
const realFiles = [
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
const realBefore = Object.fromEntries(
  await Promise.all(
    realFiles.map(async (path) => [path, await fileHash(path)]),
  ),
);
const realBackupDirs = [
  realHome,
  ...realFiles.map((path) => dirname(path)),
].filter((path, index, all) => all.indexOf(path) === index);
const strayBackups = () =>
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
const backupsBefore = new Set(strayBackups());

// ------------------------------------------------------------- fake browser bundles
async function fakeApp(name: string, bundleId: string) {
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

const clients = [
  "claude",
  "claude-desktop",
  "codex",
  "cursor",
  "gemini",
  "opencode",
  "vscode",
] as const;
const configPath: Record<(typeof clients)[number], string> = {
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
const server = resolve(root, "dist/server.js");
const gateway = resolve(root, "dist/gateway.js");

/** The launch command of our entry as each client stores it. */
async function entryOf(client: (typeof clients)[number]): Promise<{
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
  // ------------------------------------------------------------- clients: fresh HOME
  for (const client of clients) {
    const dry = await mcu(["install-client", client, "--dry-run"]);
    check(
      `${client}: dry run plans a create and writes nothing`,
      dry.exit === 0 &&
        data(dry).action === "create" &&
        data(dry).written === false &&
        !existsSync(configPath[client]),
      { exit: dry.exit, action: data(dry)?.action },
    );
    const created = await mcu(["install-client", client]);
    const entry = await entryOf(client).catch(
      (error) => ({ raw: String(error) }) as never,
    );
    check(
      `${client}: creates the entry with a stable Node and dist/server.js`,
      created.exit === 0 &&
        data(created).action === "create" &&
        inHome(data(created).path) &&
        entry.args?.[0] === server &&
        typeof entry.command === "string" &&
        existsSync(entry.command) &&
        !entry.command.includes("fnm_multishells"),
      { exit: created.exit, entry: entry.raw, stderr: created.stderr },
    );
    const before = await fileHash(configPath[client]);
    const again = await mcu(["install-client", client]);
    const backups = readdirSync(dirname(configPath[client])).filter((name) =>
      name.includes(".mcu-backup-"),
    );
    check(
      `${client}: second run is unchanged, no write, no backup`,
      again.exit === 0 &&
        data(again).action === "unchanged" &&
        data(again).written === false &&
        (await fileHash(configPath[client])) === before &&
        backups.length === 0,
      { action: data(again)?.action, backups },
    );
    const original = await readFile(configPath[client]);
    const viaGateway = await mcu(["install-client", client, "--gateway"]);
    const gatewayEntry = await entryOf(client);
    const backupPath = data(viaGateway).backup as string | undefined;
    check(
      `${client}: --gateway updates to dist/gateway.js and backs up the exact bytes`,
      viaGateway.exit === 0 &&
        data(viaGateway).action === "update" &&
        gatewayEntry.args?.[0] === gateway &&
        !!backupPath &&
        inHome(backupPath) &&
        sha(await readFile(backupPath)) === sha(original),
      { entry: gatewayEntry.raw, backup: backupPath },
    );
    await mcu(["install-client", client]);
    await cp(
      configPath[client],
      resolve(
        directory,
        `client-${client}${client === "codex" ? ".toml" : ".json"}`,
      ),
    );
  }

  // ------------------------------------------------------------- preservation
  await rm(configPath.claude, { force: true });
  const claudeOriginal = `${JSON.stringify(
    {
      numStartups: 5,
      mcpServers: {
        other: { type: "stdio", command: "/bin/echo", args: ["x"] },
        "macos-computer-use": {
          type: "stdio",
          command: "/old/node",
          args: ["/old/server.js"],
          env: { KEEP_ME: "1" },
        },
      },
      projects: { "/tmp/x": { allowedTools: [] } },
    },
    null,
    2,
  )}\n`;
  await writeFile(configPath.claude, claudeOriginal, { mode: 0o600 });
  const claudeUpdate = await mcu(["install-client", "claude"]);
  const claudeAfter = JSON.parse(await readFile(configPath.claude, "utf8"));
  const claudeMode = (await lstat(configPath.claude)).mode & 0o777;
  check(
    "claude: keeps other servers, unrelated keys, key order, the entry's env and the file mode",
    claudeUpdate.exit === 0 &&
      data(claudeUpdate).action === "update" &&
      Object.keys(claudeAfter).join() === "numStartups,mcpServers,projects" &&
      Object.keys(claudeAfter.mcpServers).join() ===
        "other,macos-computer-use" &&
      claudeAfter.mcpServers.other.command === "/bin/echo" &&
      claudeAfter.mcpServers["macos-computer-use"].env?.KEEP_ME === "1" &&
      claudeAfter.mcpServers["macos-computer-use"].args[0] === server &&
      claudeAfter.projects["/tmp/x"] !== undefined &&
      claudeMode === 0o600 &&
      sha(await readFile(data(claudeUpdate).backup as string, "utf8")) ===
        sha(claudeOriginal),
    { after: claudeAfter.mcpServers, mode: claudeMode.toString(8) },
  );

  const codexOriginal = `# My Codex settings
model = "gpt-5"

[mcp_servers.other] # keep me
command = "/bin/echo"
args = ["other"]

[mcp_servers.macos-computer-use]
enabled = true
args = [
  "/old/server.js", # an old checkout
]
command = "/old/node"
tool_timeout_sec = 600

[mcp_servers.macos-computer-use.env]
KEEP = "yes"

[profiles.fast]
model = "gpt-5-mini"
`;
  await writeFile(configPath.codex, codexOriginal);
  const codexUpdate = await mcu(["install-client", "codex"]);
  const codexText = await readFile(configPath.codex, "utf8");
  type CodexServer = {
    command?: string;
    args: string[];
    enabled?: boolean;
    tool_timeout_sec?: number;
    env: Record<string, string>;
  };
  const codexParsed = Bun.TOML.parse(codexText) as {
    mcp_servers: Record<string, CodexServer>;
    profiles: { fast: { model: string } };
  };
  check(
    "codex: edits only command/args, keeps comments, other tables, enabled, timeout and env table",
    codexUpdate.exit === 0 &&
      data(codexUpdate).action === "update" &&
      codexText.startsWith('# My Codex settings\nmodel = "gpt-5"') &&
      codexText.includes("[mcp_servers.other] # keep me") &&
      codexParsed.mcp_servers.other.command === "/bin/echo" &&
      codexParsed.mcp_servers["macos-computer-use"].args.length === 1 &&
      codexParsed.mcp_servers["macos-computer-use"].args[0] === server &&
      codexParsed.mcp_servers["macos-computer-use"].enabled === true &&
      codexParsed.mcp_servers["macos-computer-use"].tool_timeout_sec === 600 &&
      codexParsed.mcp_servers["macos-computer-use"].env.KEEP === "yes" &&
      codexParsed.profiles.fast.model === "gpt-5-mini",
    { text: codexText },
  );
  await writeFile(resolve(directory, "codex-preserved.toml"), codexText);
  const codexAgain = await mcu(["install-client", "codex"]);
  check(
    "codex: rerun on the edited file is unchanged",
    data(codexAgain)?.action === "unchanged",
  );

  // Packaged gateways add their cache directory to env. That must never replace user settings.
  const packaged = resolve(home, "packaged-runtime");
  await mkdir(resolve(packaged, "dist"), { recursive: true });
  await writeFile(
    resolve(packaged, "dist/gateway.js"),
    "// install path fixture; never executed\n",
  );
  for (const client of ["claude", "opencode", "codex"] as const) {
    const original =
      client === "codex"
        ? '[mcp_servers.macos-computer-use]\ncommand="old"\nargs=[]\nenv = { KEEP_ME = "sentinel" }\n'
        : JSON.stringify(
            client === "opencode"
              ? {
                  mcp: {
                    "macos-computer-use": {
                      type: "local",
                      command: ["old"],
                      environment: { KEEP_ME: "sentinel" },
                    },
                  },
                }
              : {
                  mcpServers: {
                    "macos-computer-use": {
                      command: "old",
                      args: [],
                      env: { KEEP_ME: "sentinel" },
                    },
                  },
                },
          );
    await writeFile(configPath[client], original);
    const updated = await mcu(["install-client", client, "--gateway"], {
      MACOS_COMPUTER_USE_PACKAGE_ROOT: packaged,
    });
    const after = await readFile(configPath[client], "utf8");
    check(
      `${client}: packaged gateway preserves existing environment settings`,
      client === "codex"
        ? updated.exit === 1 &&
            errorCode(updated) === "config_shape_unsupported" &&
            after === original
        : updated.exit === 0 &&
            after.includes('"KEEP_ME": "sentinel"') &&
            after.includes("MACOS_COMPUTER_USE_GATEWAY_DIR"),
      {
        exit: updated.exit,
        preserved: after.includes("sentinel"),
        code: errorCode(updated),
      },
    );
  }

  // ------------------------------------------------------------- refusals leave files untouched
  const refusals: [(typeof clients)[number], string, string][] = [
    [
      "vscode",
      `{\n  // my servers\n  "servers": {},\n}\n`,
      "config_has_comments",
    ],
    ["cursor", `{ "mcpServers": { broken `, "config_parse_error"],
    ["gemini", `{ "mcpServers": [] }\n`, "config_shape_unsupported"],
    [
      "codex",
      `mcp_servers = { other = { command = "x" } }\n`,
      "config_shape_unsupported",
    ],
    [
      "codex",
      `[mcp_servers]\nmacos-computer-use = { command = "x" }\n`,
      "config_shape_unsupported",
    ],
  ];
  for (const [client, text, code] of refusals) {
    await writeFile(configPath[client], text);
    const refused = await mcu(["install-client", client]);
    check(
      `${client}: refuses ${code} and leaves the file byte-identical`,
      refused.exit === 1 &&
        errorCode(refused) === code &&
        (await readFile(configPath[client], "utf8")) === text,
      { exit: refused.exit, code: errorCode(refused) },
    );
  }
  await writeFile(
    configPath.vscode,
    `{\n  // my servers\n  "servers": {},\n}\n`,
  );
  const forced = await mcu(["install-client", "vscode", "--force"]);
  check(
    "vscode: --force rewrites a commented file after backing it up",
    forced.exit === 0 &&
      (await entryOf("vscode")).args?.[0] === server &&
      (await readFile(data(forced).backup as string, "utf8")).includes(
        "// my servers",
      ),
  );

  // ------------------------------------------------------------- symlinked config
  const dotfiles = resolve(home, "dotfiles/cursor-mcp.json");
  await mkdir(dirname(dotfiles), { recursive: true });
  await writeFile(
    dotfiles,
    `{ "mcpServers": { "other": { "command": "x" } } }\n`,
  );
  await rm(configPath.cursor, { force: true });
  await symlink(dotfiles, configPath.cursor);
  const linked = await mcu(["install-client", "cursor"]);
  const stillLink = (await lstat(configPath.cursor)).isSymbolicLink();
  const target = JSON.parse(await readFile(dotfiles, "utf8"));
  check(
    "cursor: a symlinked config is written at its target and stays a link",
    linked.exit === 0 &&
      stillLink &&
      (await readlink(configPath.cursor)) === dotfiles &&
      target.mcpServers.other.command === "x" &&
      target.mcpServers["macos-computer-use"].args[0] === server,
    { target: data(linked)?.target },
  );

  // ------------------------------------------------------------- opencode .jsonc and schema
  const opencodeDir = resolve(home, ".config/opencode");
  await rm(opencodeDir, { recursive: true, force: true });
  await mkdir(opencodeDir, { recursive: true });
  await writeFile(resolve(opencodeDir, "opencode.jsonc"), `{ "theme": "x" }\n`);
  const jsonc = await mcu(["install-client", "opencode"]);
  const jsoncParsed = JSON.parse(
    await readFile(resolve(opencodeDir, "opencode.jsonc"), "utf8"),
  );
  check(
    "opencode: uses an existing opencode.jsonc and writes type local with the command array",
    jsonc.exit === 0 &&
      data(jsonc).path === resolve(opencodeDir, "opencode.jsonc") &&
      !existsSync(resolve(opencodeDir, "opencode.json")) &&
      jsoncParsed.theme === "x" &&
      jsoncParsed.mcp["macos-computer-use"].type === "local" &&
      jsoncParsed.mcp["macos-computer-use"].command[1] === server,
  );

  // ------------------------------------------------------------- overrides and node choice
  const codexHome = resolve(home, "custom-codex");
  const claudeDir = resolve(home, "custom-claude");
  const overridden = await mcu(["install-client", "codex"], {
    CODEX_HOME: codexHome,
  });
  const overriddenClaude = await mcu(["install-client", "claude"], {
    CLAUDE_CONFIG_DIR: claudeDir,
  });
  check(
    "CODEX_HOME and CLAUDE_CONFIG_DIR redirect the config files",
    data(overridden)?.path === resolve(codexHome, "config.toml") &&
      existsSync(resolve(codexHome, "config.toml")) &&
      data(overriddenClaude)?.path === resolve(claudeDir, ".claude.json"),
  );
  const badNode = await mcu([
    "install-client",
    "gemini",
    "--node",
    resolve(home, "no-node"),
  ]);
  check(
    "an unusable --node is refused",
    badNode.exit === 1 && errorCode(badNode) === "node_unusable",
  );
  const badClient = await mcu(["install-client", "notepad"]);
  check(
    "an unknown client is a usage error",
    badClient.exit === 64 && errorCode(badClient) === "usage_error",
  );

  // ------------------------------------------------------------- skills
  const skillSource = await readFile(
    resolve(root, "skills/macos-computer-use/SKILL.md"),
    "utf8",
  );
  const front = skillSource.match(/^---\nname: (.+)\ndescription: (.+)\n---\n/);
  check(
    "SKILL.md has name and a description within Codex's 500-character limit",
    front?.[1] === "macos-computer-use" && (front?.[2]?.length ?? 999) <= 500,
    { descriptionLength: front?.[2]?.length },
  );
  const skillDry = await mcu(["install-skill", "--dry-run"]);
  check(
    "install-skill --dry-run writes nothing",
    skillDry.exit === 0 &&
      !existsSync(resolve(home, ".claude/skills")) &&
      !existsSync(resolve(home, ".codex/skills")),
  );
  const skills = await mcu(["install-skill"]);
  const claudeSkill = resolve(
    home,
    ".claude/skills/macos-computer-use/SKILL.md",
  );
  const codexSkill = resolve(home, ".codex/skills/macos-computer-use/SKILL.md");
  check(
    "install-skill copies the skill into Claude Code's and Codex's folders",
    skills.exit === 0 &&
      (await readFile(claudeSkill, "utf8")) === skillSource &&
      (await readFile(codexSkill, "utf8")) === skillSource,
    data(skills),
  );
  const skillsAgain = await mcu(["install-skill"]);
  check(
    "install-skill rerun is unchanged",
    (data(skillsAgain).results as { action: string }[]).every(
      (row) => row.action === "unchanged",
    ),
  );
  await writeFile(claudeSkill, "edited by the user\n");
  const skillUpdate = await mcu(["install-skill", "claude"]);
  const skillBackup = (data(skillUpdate).results as { backup?: string }[])[0]
    ?.backup;
  check(
    "a changed skill is replaced and the old folder kept as a backup",
    skillUpdate.exit === 0 &&
      (await readFile(claudeSkill, "utf8")) === skillSource &&
      !!skillBackup &&
      (await readFile(resolve(skillBackup, "SKILL.md"), "utf8")) ===
        "edited by the user\n",
  );
  const elsewhere = resolve(home, "shared-skill");
  await mkdir(elsewhere, { recursive: true });
  await writeFile(resolve(elsewhere, "SKILL.md"), "shared\n");
  await rm(resolve(home, ".codex/skills/macos-computer-use"), {
    recursive: true,
  });
  await symlink(elsewhere, resolve(home, ".codex/skills/macos-computer-use"));
  const linkedSkill = await mcu(["install-skill", "codex"]);
  check(
    "a symlinked skill folder is refused and left alone",
    linkedSkill.exit === 1 &&
      errorCode(linkedSkill) === "skill_is_symlink" &&
      (await readFile(resolve(elsewhere, "SKILL.md"), "utf8")) === "shared\n",
  );

  // ------------------------------------------------------------- browsers
  const listed = await mcu(["browsers"]);
  const rows =
    (data(listed).browsers as { id: string; installed: boolean }[]) ?? [];
  const installedIds = rows.filter((row) => row.installed).map((row) => row.id);
  check(
    "browsers: detects Chrome, Edge, Arc and Helium by bundle ID, not the impostor Brave",
    installedIds.join() === "chrome,edge,arc,helium",
    { installedIds },
  );
  const manifestFor = (dir: string) =>
    resolve(
      home,
      "Library/Application Support",
      dir,
      "NativeMessagingHosts/dev.novnski.macos_computer_use.json",
    );
  const dirs: Record<string, string> = {
    chrome: "Google/Chrome",
    edge: "Microsoft Edge",
    arc: "Arc/User Data",
    helium: "net.imput.helium",
  };
  const foreign = manifestFor(dirs.helium as string);
  await mkdir(dirname(foreign), { recursive: true });
  const foreignText = `${JSON.stringify({ name: "dev.novnski.macos_computer_use", path: "/opt/another-copy/host", type: "stdio", allowed_origins: [] }, null, 2)}\n`;
  await writeFile(foreign, foreignText);
  const browserDry = await mcu(["install-browser", "--dry-run"]);
  check(
    "install-browser --dry-run writes no manifest",
    browserDry.exit === 1 &&
      !existsSync(manifestFor(dirs.chrome as string)) &&
      !existsSync(
        resolve(
          home,
          "Library/Application Support/macOS Computer Use MCP/native-hosts.json",
        ),
      ),
  );
  const registered = await mcu(["install-browser"]);
  const results =
    (data(registered).results as { browser: string; action: string }[]) ?? [];
  const extensionId = data(registered).extensionId as string;
  const launcher = data(registered).launcher as string;
  const manifests = await Promise.all(
    ["chrome", "edge", "arc"].map(async (id) =>
      JSON.parse(await readFile(manifestFor(dirs[id] as string), "utf8")),
    ),
  );
  check(
    "install-browser registers the installed browsers and reports the foreign Helium host (exit 1)",
    registered.exit === 1 &&
      results.map((row) => `${row.browser}:${row.action}`).join() ===
        "chrome:create,edge:create,arc:create,helium:foreign_host" &&
      manifests.every(
        (manifest) =>
          manifest.path === launcher &&
          manifest.allowed_origins.length === 1 &&
          manifest.allowed_origins[0] === `chrome-extension://${extensionId}/`,
      ) &&
      (await readFile(foreign, "utf8")) === foreignText,
    { results },
  );
  const launcherText = await readFile(launcher, "utf8");
  check(
    "the launcher runs a stable Node with dist/browser-host.js and is executable",
    launcherText.includes(resolve(root, "dist/browser-host.js")) &&
      !launcherText.includes("fnm_multishells") &&
      ((await lstat(launcher)).mode & 0o111) !== 0,
    { launcher: launcherText },
  );
  const setupFile = JSON.parse(
    await readFile(
      resolve(
        home,
        "Library/Application Support/macOS Computer Use MCP/browser-setup.json",
      ),
      "utf8",
    ),
  );
  const hostsFile = JSON.parse(
    await readFile(
      resolve(
        home,
        "Library/Application Support/macOS Computer Use MCP/native-hosts.json",
      ),
      "utf8",
    ),
  );
  check(
    "browser-setup.json stays string-only (older workers read it) and native-hosts.json lists the owned hosts",
    Object.values(setupFile).every((value) => typeof value === "string") &&
      setupFile.nativeHost === manifestFor(dirs.chrome as string) &&
      hostsFile.browsers.map((row: { id: string }) => row.id).join() ===
        "chrome,edge,arc",
    {
      setupFile,
      hosts: hostsFile.browsers.map((row: { id: string }) => row.id),
    },
  );
  const replaced = await mcu([
    "install-browser",
    "--browser",
    "helium",
    "--replace",
  ]);
  const heliumResult = (
    data(replaced).results as { action: string; backup?: string }[]
  )[0];
  check(
    "--replace backs up the foreign manifest and takes it over",
    replaced.exit === 0 &&
      heliumResult?.action === "update" &&
      JSON.parse(await readFile(foreign, "utf8")).path === launcher &&
      (await readFile(heliumResult.backup as string, "utf8")) === foreignText,
  );
  const browserAgain = await mcu(["install-browser"]);
  check(
    "install-browser rerun is unchanged everywhere",
    browserAgain.exit === 0 &&
      (data(browserAgain).results as { action: string }[]).every(
        (row) => row.action === "unchanged",
      ) &&
      data(browserAgain).launcherAction === "unchanged",
  );
  const unknownBrowser = await mcu([
    "install-browser",
    "--browser",
    "netscape",
  ]);
  check("an unknown browser is a usage error", unknownBrowser.exit === 64);
  const all = await mcu(["install-browser", "--all"]);
  check(
    "--all registers every supported Chromium browser directory",
    all.exit === 0 && (data(all).results as unknown[]).length === 18,
    { count: (data(all).results as unknown[]).length },
  );
  await cp(
    resolve(home, "Library/Application Support/macOS Computer Use MCP"),
    resolve(directory, "setup-files"),
    { recursive: true },
  );

  // The registered launcher speaks Chrome's native messaging protocol through the real host.
  const host = Bun.spawn([launcher], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      MACOS_COMPUTER_USE_APP_PATH: resolve(home, "no-worker.app"),
      MACOS_COMPUTER_USE_SOCKET_PATH: socketPath("no-worker.sock"),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const hello = Buffer.from(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      instanceId: "e2e",
      name: "E2E",
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32LE(hello.length);
  host.stdin.write(Buffer.concat([header, hello]));
  await host.stdin.flush();
  const reader = host.stdout.getReader();
  let received = Buffer.alloc(0);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(deadline - Date.now()).then(() => ({
        done: true,
        value: undefined,
      })),
    ]);
    if (chunk.value)
      received = Buffer.concat([received, Buffer.from(chunk.value)]);
    if (
      chunk.done ||
      (received.length >= 4 && received.length >= 4 + received.readUInt32LE(0))
    )
      break;
  }
  const reply =
    received.length >= 4
      ? JSON.parse(
          received.subarray(4, 4 + received.readUInt32LE(0)).toString(),
        )
      : undefined;
  await host.stdin.end();
  host.kill();
  check(
    "the registered launcher answers a native-messaging hello with ready",
    reply?.type === "ready",
    { reply },
  );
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

const failed = checks.filter((item) => !item.passed);
const result = {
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
