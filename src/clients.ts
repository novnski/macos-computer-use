// `mcu install-client`: one MCP server entry in each client's own config file
// (docs/features/distribution.md, items 20–31).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  type Action,
  type ConfigFile,
  jsonStyle,
  parseJsonConfig,
  readConfig,
  sameJson,
  stringifyJson,
  writeConfig,
} from "./config-files.js";
import {
  layout as currentLayout,
  gatewayDirectory,
  InstallError,
  type Layout,
  type NodeChoice,
  stableNode,
  stableNpx,
} from "./layout.js";

export const clientIds = [
  "claude",
  "claude-desktop",
  "codex",
  "cursor",
  "gemini",
  "opencode",
  "vscode",
] as const;
export type ClientId = (typeof clientIds)[number];

export type Launch = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};
export type ClientResult = {
  client: ClientId;
  name: string;
  path: string;
  target: string;
  action: Action;
  written: boolean;
  backup?: string;
  launch: Launch;
  node?: { path: string; version: string; source: string };
  entry: unknown;
  notes: string[];
};

const home = () => homedir();

/** Every location derives from HOME or the client's own override, so tests use a temporary HOME. */
export function clientConfigPath(client: ClientId): string {
  switch (client) {
    case "claude":
      return resolve(process.env.CLAUDE_CONFIG_DIR ?? home(), ".claude.json");
    case "claude-desktop":
      return resolve(
        home(),
        "Library/Application Support/Claude/claude_desktop_config.json",
      );
    case "codex":
      return resolve(
        process.env.CODEX_HOME ?? resolve(home(), ".codex"),
        "config.toml",
      );
    case "cursor":
      return resolve(home(), ".cursor/mcp.json");
    case "gemini":
      return resolve(home(), ".gemini/settings.json");
    case "opencode": {
      const directory = resolve(
        process.env.XDG_CONFIG_HOME ?? resolve(home(), ".config"),
        "opencode",
      );
      const json = resolve(directory, "opencode.json");
      const jsonc = resolve(directory, "opencode.jsonc");
      return !existsSync(json) && existsSync(jsonc) ? jsonc : json;
    }
    case "vscode":
      return resolve(home(), "Library/Application Support/Code/User/mcp.json");
  }
}

export const clientNames: Record<ClientId, string> = {
  claude: "Claude Code",
  "claude-desktop": "Claude Desktop",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  opencode: "opencode",
  vscode: "VS Code",
};

/**
 * The command a client runs. From an npx cache a path would vanish, so the entry asks npx for this
 * exact version instead.
 */
export function launchFor(
  options: { gateway?: boolean; node?: string },
  where: Layout = currentLayout(),
): { launch: Launch; node: NodeChoice } {
  const node = stableNode(options.node);
  if (!node.supported && !options.node)
    throw new InstallError(
      "node_unsupported",
      `Node ${node.version} at ${node.path} is outside >=22 <26.`,
    );
  if (where.kind === "npx")
    return {
      node,
      launch: {
        command: stableNpx(node),
        args: [
          "-y",
          `macos-computer-use@${where.version}`,
          options.gateway ? "gateway" : "mcp",
        ],
        ...(options.gateway
          ? { env: { MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDirectory(where) } }
          : {}),
      },
    };
  const script = options.gateway ? where.gateway : where.server;
  if (!existsSync(script))
    throw new InstallError(
      "runtime_missing",
      `${script} does not exist. Run bun run build first.`,
    );
  // Outside a checkout the gateway's default directory would be inside the package or app bundle.
  const env =
    options.gateway && where.kind !== "checkout"
      ? { MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDirectory(where) }
      : undefined;
  return {
    node,
    launch: { command: node.path, args: [script], ...(env ? { env } : {}) },
  };
}

/** The entry in the client's own shape. Extra fields the user added to an existing entry are kept. */
function entryFor(client: ClientId, launch: Launch): Record<string, unknown> {
  const env = launch.env ? { env: launch.env } : {};
  switch (client) {
    case "claude":
    case "vscode":
      return {
        type: "stdio",
        command: launch.command,
        args: launch.args,
        ...env,
      };
    case "opencode":
      return {
        type: "local",
        command: [launch.command, ...launch.args],
        enabled: true,
        ...(launch.env ? { environment: launch.env } : {}),
      };
    default:
      return { command: launch.command, args: launch.args, ...env };
  }
}

const containerKey: Record<Exclude<ClientId, "codex">, string> = {
  claude: "mcpServers",
  "claude-desktop": "mcpServers",
  cursor: "mcpServers",
  gemini: "mcpServers",
  opencode: "mcp",
  vscode: "servers",
};

function planJson(
  client: Exclude<ClientId, "codex">,
  file: ConfigFile,
  name: string,
  launch: Launch,
  force: boolean,
): { action: Action; text: string; entry: unknown } {
  const ours = entryFor(client, launch);
  const key = containerKey[client];
  const manual = JSON.stringify({ [key]: { [name]: ours } }, null, 2);
  const config = parseJsonConfig(file, force, manual);
  const container = config[key] ?? {};
  if (!container || typeof container !== "object" || Array.isArray(container))
    throw new InstallError(
      "config_shape_unsupported",
      `${file.path}: "${key}" is not an object; nothing was changed. Add this by hand:\n${manual}`,
    );
  const servers = container as Record<string, unknown>;
  const previous = servers[name];
  const merged =
    previous && typeof previous === "object" && !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>), ...ours }
      : ours;
  const envKey = client === "opencode" ? "environment" : "env";
  if (ours[envKey] && previous && typeof previous === "object") {
    const existing = (previous as Record<string, unknown>)[envKey];
    if (
      existing !== undefined &&
      (!existing || typeof existing !== "object" || Array.isArray(existing))
    )
      throw new InstallError(
        "config_shape_unsupported",
        `${file.path}: the existing ${envKey} is not an object; nothing was changed.`,
      );
    merged[envKey] = {
      ...(existing as Record<string, unknown> | undefined),
      ...(ours[envKey] as Record<string, unknown>),
    };
  }
  if (sameJson(previous, merged))
    return { action: "unchanged", text: file.text, entry: merged };
  if (!file.exists && client === "opencode")
    config.$schema = "https://opencode.ai/config.json";
  config[key] = { ...servers, [name]: merged };
  return {
    action: file.exists && previous !== undefined ? "update" : "create",
    text: stringifyJson(config, jsonStyle(file.text)),
    entry: merged,
  };
}

const tomlString = (value: string) => JSON.stringify(value);
const tomlArray = (values: string[]) =>
  `[${values.map(tomlString).join(", ")}]`;

/**
 * Codex's TOML, edited as text so the user's comments and layout survive: only `command`, `args`
 * (and `tool_timeout_sec` when absent) inside [mcp_servers.<name>] are written.
 */
function planCodex(
  file: ConfigFile,
  name: string,
  launch: Launch,
): { action: Action; text: string; entry: unknown } {
  const lines = file.text === "" ? [] : file.text.split("\n");
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:"${escaped}"|'${escaped}'|${escaped})\\s*\\]\\s*(?:#.*)?$`,
  );
  const anyHeader = /^\s*\[/;
  const manual = `[mcp_servers.${name}]\ncommand = ${tomlString(launch.command)}\nargs = ${tomlArray(launch.args)}\ntool_timeout_sec = 180`;
  // Shapes a line edit cannot handle safely: an inline or dotted mcp_servers at the root, or this
  // server as an inline table or dotted keys inside [mcp_servers].
  let table = "";
  const inline = new RegExp(`^\\s*["']?${escaped}["']?\\s*[=.]`);
  for (const line of lines) {
    if (anyHeader.test(line)) {
      table = line.replace(/#.*$/, "").replace(/\s+/g, "");
      continue;
    }
    if (
      (table === "" && /^\s*mcp_servers\s*[=.]/.test(line)) ||
      (table === "[mcp_servers]" && inline.test(line))
    )
      throw new InstallError(
        "config_shape_unsupported",
        `${file.path} defines mcp_servers inline or with dotted keys; nothing was changed. Add this by hand:\n${manual}`,
      );
  }
  const starts = lines.flatMap((line, index) =>
    header.test(line) ? [index] : [],
  );
  if (starts.length > 1)
    throw new InstallError(
      "config_parse_error",
      `${file.path} defines [mcp_servers.${name}] more than once; nothing was changed.`,
    );
  const managed: Record<string, string> = {
    command: `command = ${tomlString(launch.command)}`,
    args: `args = ${tomlArray(launch.args)}`,
  };
  if (launch.env) {
    if (
      lines.some((line) =>
        new RegExp(
          `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*["']?${escaped}["']?\\s*\\.\\s*env\\s*\\]`,
        ).test(line),
      )
    )
      throw new InstallError(
        "config_shape_unsupported",
        `${file.path} has an [mcp_servers.${name}.env] table; add MACOS_COMPUTER_USE_GATEWAY_DIR there by hand. Nothing was changed.`,
      );
    managed.env = `env = { ${Object.entries(launch.env)
      .map(([key, value]) => `${key} = ${tomlString(value)}`)
      .join(", ")} }`;
  }
  if (starts.length === 0) {
    const block = [`[mcp_servers.${name}]`, ...Object.values(managed)];
    block.push("tool_timeout_sec = 180");
    const body = file.text.replace(/\n*$/, "");
    return {
      action: "create",
      text: `${body}${body ? "\n\n" : ""}${block.join("\n")}\n`,
      entry: { command: launch.command, args: launch.args },
    };
  }
  const start = starts[0] as number;
  let end = start + 1;
  while (end < lines.length && !anyHeader.test(lines[end] as string)) end++;
  const body = lines.slice(start + 1, end);
  // Remove existing values of the keys we manage, including multi-line arrays.
  const kept: string[] = [];
  const current: Record<string, string> = {};
  for (let index = 0; index < body.length; index++) {
    const line = body[index] as string;
    const key = line.match(/^\s*(command|args|env)\s*=/)?.[1];
    // The user's own env stays unless this entry manages one (the gateway outside a checkout).
    if (key === "env" && managed.env === undefined) {
      kept.push(line);
      continue;
    }
    if (!key) {
      kept.push(line);
      continue;
    }
    let value = line;
    let depth = 0;
    let quote: string | undefined;
    const count = (text: string) => {
      for (let at = 0; at < text.length; at++) {
        const char = text[at];
        if (quote) {
          if (char === "\\" && quote === '"') at++;
          else if (char === quote) quote = undefined;
        } else if (char === '"' || char === "'") quote = char;
        else if (char === "[") depth++;
        else if (char === "]") depth--;
        else if (char === "#") return;
      }
    };
    count(line.slice(line.indexOf("=") + 1));
    while (depth > 0 && index + 1 < body.length) {
      index++;
      value += `\n${body[index]}`;
      count(body[index] as string);
    }
    current[key] = value.trim();
  }
  // A textual editor cannot safely merge arbitrary TOML inline tables. Preserve them exactly
  // and ask for a manual edit, just as for an existing [mcp_servers.<name>.env] table above.
  if (managed.env && current.env && current.env !== managed.env)
    throw new InstallError(
      "config_shape_unsupported",
      `${file.path} already has an env value for this server. Nothing was changed; preserve it and update the command, args and MACOS_COMPUTER_USE_GATEWAY_DIR by hand.\n${manual}`,
    );
  const hasTimeout = kept.some((line) => /^\s*tool_timeout_sec\s*=/.test(line));
  if (
    Object.keys(managed).every((key) => current[key] === managed[key]) &&
    hasTimeout
  )
    return {
      action: "unchanged",
      text: file.text,
      entry: { command: launch.command, args: launch.args },
    };
  const insert = Object.values(managed);
  if (!hasTimeout) insert.push("tool_timeout_sec = 180");
  const next = [
    ...lines.slice(0, start + 1),
    ...insert,
    ...kept,
    ...lines.slice(end),
  ];
  return {
    action: "update",
    text: next.join("\n"),
    entry: { command: launch.command, args: launch.args },
  };
}

export async function installClient(
  client: ClientId,
  options: {
    dryRun?: boolean;
    gateway?: boolean;
    force?: boolean;
    node?: string;
    name?: string;
  } = {},
): Promise<ClientResult> {
  const name = options.name ?? "macos-computer-use";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name))
    throw new InstallError(
      "usage_error",
      "--name must be 1–64 letters, digits, '-' or '_'.",
    );
  const { launch, node } = launchFor(options);
  const path = clientConfigPath(client);
  const file = await readConfig(path);
  const plan =
    client === "codex"
      ? planCodex(file, name, launch)
      : planJson(client, file, name, launch, options.force ?? false);
  const notes: string[] = [];
  if (file.symlink) notes.push(`writes the link target ${file.target}`);
  if (options.gateway)
    notes.push(
      "gateway: call session_open once per chat and pass session_id to every tool",
    );
  if (client === "claude" && process.env.CLAUDE_CONFIG_DIR)
    notes.push("CLAUDE_CONFIG_DIR is set; the entry goes in that directory");
  let saved: string | undefined;
  let written = false;
  if (!options.dryRun && plan.action !== "unchanged") {
    saved = (await writeConfig(file, plan.text)).backup;
    written = true;
  }
  return {
    client,
    name,
    path,
    target: file.target,
    action: plan.action,
    written,
    ...(saved ? { backup: saved } : {}),
    launch,
    node: { path: node.path, version: node.version, source: node.source },
    entry: plan.entry,
    notes,
  };
}

/** Read-only: which clients list this server and with which command. */
export async function configuredClients(name = "macos-computer-use") {
  const rows: {
    client: ClientId;
    path: string;
    configured: boolean;
    command?: unknown;
  }[] = [];
  for (const client of clientIds) {
    const path = clientConfigPath(client);
    const file = await readConfig(path).catch(() => undefined);
    if (!file?.exists) {
      rows.push({ client, path, configured: false });
      continue;
    }
    if (client === "codex") {
      const configured = new RegExp(
        `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*"?${name}"?\\s*\\]`,
        "m",
      ).test(file.text);
      rows.push({ client, path, configured });
      continue;
    }
    try {
      const config = parseJsonConfig(file, true, "");
      const entry = (
        config[containerKey[client]] as Record<string, unknown> | undefined
      )?.[name] as Record<string, unknown> | undefined;
      rows.push({
        client,
        path,
        configured: !!entry,
        ...(entry ? { command: entry.command } : {}),
      });
    } catch {
      rows.push({ client, path, configured: false });
    }
  }
  return rows;
}
