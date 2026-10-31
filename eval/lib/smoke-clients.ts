import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { productLaunch } from "../../scripts/product-entrypoints.js";
import { add, jsonLines, quiet } from "./smoke-client-utils.js";
import type { Cli, Parsed } from "./smoke-types.js";
export function smokeClients(
  checkout: string,
  serverName: string,
  blockedTools: string[],
  flag: (name: string) => string | undefined,
) {
  const claude: Cli = {
    name: "claude",
    auth() {
      const status = quiet("claude", ["auth", "status"]);
      return /"loggedIn":\s*true/.test(status.out)
        ? undefined
        : "not logged in (claude auth status)";
    },
    async prepare(dir, env, prompt) {
      const launch = productLaunch(checkout, "mcp", env);
      env = launch.env;
      const config = resolve(dir, "mcp.json");
      await writeFile(
        config,
        JSON.stringify(
          {
            mcpServers: {
              [serverName]: { command: launch.command, args: launch.args, env },
            },
          },
          null,
          2,
        ),
      );
      return {
        config: [config],
        env: {},
        args: [
          "claude",
          "-p",
          prompt,
          "--mcp-config",
          config,
          "--strict-mcp-config",
          "--tools",
          "",
          "--allowedTools",
          `mcp__${serverName}`,
          "--disallowedTools",
          ...blockedTools.map((tool) => `mcp__${serverName}__${tool}`),
          "--setting-sources",
          "project",
          "--no-session-persistence",
          "--max-budget-usd",
          "1",
          "--output-format",
          "stream-json",
          "--verbose",
        ],
      };
    },
    parse(stdout) {
      const parsed: Parsed = {
        finalText: "",
        toolCalls: [],
        usage: {},
        errors: [],
      };
      for (const event of jsonLines(stdout)) {
        if (event.type === "system" && event.subtype === "init") {
          parsed.model = String(event.model ?? "");
          const servers = (event.mcp_servers ?? []) as {
            name: string;
            status: string;
          }[];
          parsed.mcpStatus = servers
            .map((s) => `${s.name}:${s.status}`)
            .join(",");
        }
        if (event.type === "assistant") {
          const content = ((event.message as { content?: unknown[] })
            ?.content ?? []) as {
            type: string;
            name?: string;
          }[];
          for (const block of content)
            if (block.type === "tool_use" && block.name)
              parsed.toolCalls.push(block.name);
        }
        if (event.type === "result") {
          parsed.finalText = String(event.result ?? "");
          const usage = (event.usage ?? {}) as Record<string, number>;
          parsed.usage = {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            cacheReadTokens: usage.cache_read_input_tokens,
            cacheWriteTokens: usage.cache_creation_input_tokens,
            costUsd: event.total_cost_usd as number | undefined,
          };
          if (event.is_error)
            parsed.errors.push(String(event.subtype ?? "error"));
        }
      }
      return parsed;
    },
  };

  const codex: Cli = {
    name: "codex",
    auth() {
      const status = quiet("codex", ["login", "status"]);
      return status.code === 0 && /logged in/i.test(status.out)
        ? undefined
        : "not logged in (codex login status)";
    },
    async prepare(dir, env, prompt) {
      const launch = productLaunch(checkout, "mcp", env);
      env = launch.env;
      const toml = (value: unknown) => JSON.stringify(value);
      const envTable = `{${Object.entries(env)
        .map(([key, value]) => `${key}=${toml(value)}`)
        .join(",")}}`;
      const overrides = [
        `mcp_servers.${serverName}.command=${toml(launch.command)}`,
        `mcp_servers.${serverName}.args=${toml(launch.args)}`,
        `mcp_servers.${serverName}.env=${envTable}`,
        `mcp_servers.${serverName}.disabled_tools=${toml(blockedTools)}`,
        `mcp_servers.${serverName}.tool_timeout_sec=120`,
        // Our mutating tools carry destructive annotations, which codex otherwise asks to
        // approve; with approvals off it refuses them. Approve this server's tools only.
        `mcp_servers.${serverName}.default_tools_approval_mode=${toml("approve")}`,
        `approval_policy=${toml("never")}`,
      ];
      // Recorded for repeatability; codex reads these from the flags below, not from this file.
      const record = resolve(dir, "codex-overrides.txt");
      await writeFile(record, `${overrides.join("\n")}\n`);
      return {
        config: [record],
        env: {},
        args: [
          "codex",
          "exec",
          "--json",
          "--ephemeral",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--sandbox",
          "read-only",
          "--cd",
          dir,
          ...overrides.flatMap((item) => ["-c", item]),
          prompt,
        ],
      };
    },
    parse(stdout) {
      const parsed: Parsed = {
        finalText: "",
        toolCalls: [],
        usage: {},
        errors: [],
      };
      for (const event of jsonLines(stdout)) {
        const item = event.item as Record<string, unknown> | undefined;
        if (event.type === "item.completed" && item) {
          if (item.type === "mcp_tool_call")
            parsed.toolCalls.push(`${item.server}.${item.tool}`);
          if (item.type === "agent_message")
            parsed.finalText = String(item.text ?? "");
          if (item.type === "command_execution")
            parsed.toolCalls.push(
              `shell:${String(item.command ?? "").slice(0, 80)}`,
            );
          if (item.type === "error")
            parsed.errors.push(String(item.message ?? "error"));
        }
        if (event.type === "turn.completed") {
          const usage = (event.usage ?? {}) as Record<string, number>;
          parsed.usage.inputTokens = add(
            parsed.usage.inputTokens,
            usage.input_tokens,
          );
          parsed.usage.cacheReadTokens = add(
            parsed.usage.cacheReadTokens,
            usage.cached_input_tokens,
          );
          parsed.usage.outputTokens = add(
            parsed.usage.outputTokens,
            usage.output_tokens,
          );
        }
        if (event.type === "turn.failed" || event.type === "error")
          parsed.errors.push(JSON.stringify(event).slice(0, 300));
      }
      return parsed;
    },
  };

  const gemini: Cli = {
    name: "gemini",
    auth() {
      if (process.env.GEMINI_API_KEY) return undefined;
      return existsSync(resolve(homedir(), ".gemini/oauth_creds.json"))
        ? undefined
        : "no Gemini credentials (~/.gemini/oauth_creds.json or GEMINI_API_KEY)";
    },
    async prepare(dir, env, prompt) {
      const launch = productLaunch(checkout, "mcp", env);
      env = launch.env;
      const settings = {
        mcpServers: {
          [serverName]: {
            command: launch.command,
            args: launch.args,
            env,
            timeout: 120000,
            trust: true,
            excludeTools: blockedTools,
          },
        },
        tools: {
          exclude: [
            "run_shell_command",
            "write_file",
            "replace",
            "web_fetch",
            "google_web_search",
          ],
        },
      };
      // Project settings in the temporary working directory, plus the same file as system
      // settings so an untrusted-folder policy cannot drop it. Neither is a user config file.
      await mkdir(resolve(dir, ".gemini"), { recursive: true });
      const project = resolve(dir, ".gemini/settings.json");
      const system = resolve(dir, "system-settings.json");
      await writeFile(project, JSON.stringify(settings, null, 2));
      await writeFile(system, JSON.stringify(settings, null, 2));
      return {
        config: [project, system],
        env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: system },
        args: [
          "gemini",
          "-p",
          prompt,
          "--output-format",
          "json",
          "--approval-mode",
          "yolo",
          "--allowed-mcp-server-names",
          serverName,
        ],
      };
    },
    parse(stdout) {
      const parsed: Parsed = {
        finalText: "",
        toolCalls: [],
        usage: {},
        errors: [],
      };
      const start = stdout.indexOf("{");
      let output: Record<string, unknown> = {};
      try {
        output = JSON.parse(stdout.slice(start));
      } catch {
        parsed.errors.push("unparsed JSON output");
      }
      parsed.finalText = String(output.response ?? "");
      const stats = (output.stats ?? {}) as Record<string, unknown>;
      const models = (stats.models ?? {}) as Record<
        string,
        { tokens?: Record<string, number> }
      >;
      parsed.model = Object.keys(models).join(",");
      for (const model of Object.values(models)) {
        const tokens = model.tokens ?? {};
        parsed.usage.inputTokens = add(parsed.usage.inputTokens, tokens.prompt);
        parsed.usage.outputTokens = add(
          parsed.usage.outputTokens,
          tokens.candidates,
        );
        parsed.usage.cacheReadTokens = add(
          parsed.usage.cacheReadTokens,
          tokens.cached,
        );
      }
      const byName = ((stats.tools as Record<string, unknown> | undefined)
        ?.byName ?? {}) as Record<string, { count?: number }>;
      for (const [name, value] of Object.entries(byName))
        for (let i = 0; i < (value.count ?? 1); i++)
          parsed.toolCalls.push(name);
      if (output.error)
        parsed.errors.push(JSON.stringify(output.error).slice(0, 300));
      return parsed;
    },
    unusable(stdout, stderr) {
      const match = `${stdout}\n${stderr}`.match(
        /IneligibleTierError[^\n]*|Error authenticating[^\n]*/,
      );
      return match
        ? `account cannot use Gemini CLI: ${match[0].slice(0, 200)}`
        : undefined;
    },
  };

  const opencode: Cli = {
    name: "opencode",
    auth() {
      const list = quiet("opencode", ["auth", "list"]);
      return list.code === 0 && /stored|api|oauth/i.test(list.out)
        ? undefined
        : "no stored opencode credentials (opencode auth list)";
    },
    async prepare(dir, env, prompt) {
      const launch = productLaunch(checkout, "mcp", env);
      env = launch.env;
      const config = resolve(dir, "opencode.json");
      await writeFile(
        config,
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            mcp: {
              [serverName]: {
                type: "local",
                command: [launch.command, ...launch.args],
                environment: env,
                enabled: true,
              },
            },
            tools: {
              bash: false,
              edit: false,
              write: false,
              patch: false,
              webfetch: false,
              ...Object.fromEntries(
                blockedTools.map((tool) => [`${serverName}_${tool}`, false]),
              ),
            },
          },
          null,
          2,
        ),
      );
      return {
        config: [config],
        env: { OPENCODE_CONFIG: config },
        args: [
          "opencode",
          "run",
          "--standalone",
          "--format",
          "json",
          "--auto",
          ...(flag("opencode-model")
            ? ["--model", flag("opencode-model") as string]
            : []),
          prompt,
        ],
      };
    },
    fatal: (stdout) => /^\{"type":"error"/m.test(stdout),
    parse(stdout) {
      const parsed: Parsed = {
        finalText: "",
        toolCalls: [],
        usage: {},
        errors: [],
      };
      const texts: string[] = [];
      for (const event of jsonLines(stdout)) {
        const part = (event.part ?? event) as Record<string, unknown>;
        const type = String(event.type ?? part.type ?? "");
        if (type.includes("tool") && typeof part.tool === "string") {
          parsed.toolCalls.push(part.tool);
          // opencode 2 exposes MCP tools through a code-mode `execute` tool: count the calls to
          // our server inside the code it ran.
          const code = (
            part.state as { input?: { code?: unknown } } | undefined
          )?.input?.code;
          if (typeof code === "string")
            for (const match of code.matchAll(
              new RegExp(`tools\\.${serverName}\\.(\\w+)\\(`, "g"),
            ))
              parsed.toolCalls.push(`${serverName}.${match[1]}`);
        }
        if (type === "text" && typeof part.text === "string")
          texts.push(part.text);
        if (
          type.includes("step") &&
          part.tokens &&
          typeof part.tokens === "object"
        ) {
          const tokens = part.tokens as Record<string, unknown>;
          const cache = (tokens.cache ?? {}) as Record<string, number>;
          parsed.usage.inputTokens = add(
            parsed.usage.inputTokens,
            tokens.input,
          );
          parsed.usage.outputTokens = add(
            parsed.usage.outputTokens,
            tokens.output,
          );
          parsed.usage.cacheReadTokens = add(
            parsed.usage.cacheReadTokens,
            cache.read,
          );
          parsed.usage.cacheWriteTokens = add(
            parsed.usage.cacheWriteTokens,
            cache.write,
          );
          parsed.usage.costUsd = add(parsed.usage.costUsd, part.cost);
        }
        if (typeof part.modelID === "string") parsed.model = part.modelID;
        if (type === "error")
          parsed.errors.push(JSON.stringify(event).slice(0, 300));
      }
      parsed.finalText = texts.join("\n");
      return parsed;
    },
  };
  const registry: Record<string, Cli> = { claude, codex, gemini, opencode };

  // ---------------------------------------------------------------- run
  return registry;
}
