import { existsSync, readdirSync } from "node:fs";
import { cp, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
export async function phase1(suiteContext: {
  clients: typeof import("./installers.js").clients;
  mcu: typeof import("./installers.js").mcu;
  check: typeof import("./installers.js").check;
  data: typeof import("./installers.js").data;
  configPath: typeof import("./installers.js").configPath;
  entryOf: typeof import("./installers.js").entryOf;
  inHome: typeof import("./installers.js").inHome;
  server: typeof import("./installers.js").server;
  fileHash: typeof import("./installers.js").fileHash;
  gateway: typeof import("./installers.js").gateway;
  sha: typeof import("./installers.js").sha;
  directory: typeof import("./installers.js").directory;
  home: typeof import("./installers.js").home;
}) {
  const {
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
  } = suiteContext;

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
  return { packaged };
}
