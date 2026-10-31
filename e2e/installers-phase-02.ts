import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
export async function phase2(suiteContext: {
  configPath: typeof import("./installers.js").configPath;
  mcu: typeof import("./installers.js").mcu;
  packaged: string;
  check: typeof import("./installers.js").check;
  errorCode: typeof import("./installers.js").errorCode;
  clients: typeof import("./installers.js").clients;
  entryOf: typeof import("./installers.js").entryOf;
  server: typeof import("./installers.js").server;
  data: typeof import("./installers.js").data;
  home: typeof import("./installers.js").home;
  root: typeof import("./installers.js").root;
}) {
  const {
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
  } = suiteContext;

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
  return { skillSource, claudeSkill, skillsAgain };
}
