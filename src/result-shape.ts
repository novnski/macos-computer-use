// Result shape per client (docs/features/perception-budget.md). Clients forward different parts
// of a tool result to their model: Claude Code builds it from `content`; Codex sends only the
// serialized structuredContent when present and drops `content`, images included; an Executor
// script sees the whole result and turns inline images into base64 text if it returns them.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/server";
import { validateImage } from "./images.js";
import { ResultLinks } from "./result-links.js";

/** Clients that hand the model only structuredContent when it is present. */
export const singleFormClients = ["codex-mcp-client"];
/** Clients that render inline images for their model, also behind the gateway. */
export const imageClients = ["claude-code", "codex-mcp-client"];
/**
 * This repository's gateway (dist/gateway.js) names its session clients
 * "<outer client> via macos-computer-use-gateway", or just the suffix's name when the outer
 * client is unknown (its catalog client).
 */
export const gatewayClient = "macos-computer-use-gateway";
const viaGateway = ` via ${gatewayClient}`;
/** The client behind this connection, and whether it comes through the gateway. */
export function clientIdentity(name: string) {
  if (name === gatewayClient) return { gateway: true, outer: "" };
  if (name.endsWith(viaGateway))
    return { gateway: true, outer: name.slice(0, -viaGateway.length) };
  return { gateway: false, outer: name };
}
const imageTtlMs = 30 * 60 * 1000;

function choice<T extends string>(name: string, allowed: readonly T[]): T {
  const value = process.env[name] || allowed[0];
  if (!allowed.includes(value as T))
    throw new Error(
      `${name} must be one of ${allowed.join(", ")} (got ${JSON.stringify(process.env[name])})`,
    );
  return value as T;
}

type Content = { type: string; data?: string; mimeType?: string };
type Result = {
  content?: Content[];
  structuredContent?: unknown;
  [key: string]: unknown;
};
type Tool = { outputSchema?: unknown; outputSchemaJson?: unknown };

/**
 * Wraps tool registration so results take the shape the connected client can use:
 * MACOS_COMPUTER_USE_STRUCTURED_CONTENT auto|on|off and MACOS_COMPUTER_USE_IMAGE_OUTPUT
 * auto|inline|file. Call before registering tools. Unknown values throw.
 */
export function trackResultShape(server: McpServer) {
  const structured = choice("MACOS_COMPUTER_USE_STRUCTURED_CONTENT", [
    "auto",
    "on",
    "off",
  ] as const);
  const images = choice("MACOS_COMPUTER_USE_IMAGE_OUTPUT", [
    "auto",
    "inline",
    "file",
  ] as const);
  const client = () =>
    clientIdentity(server.server.getClientVersion()?.name ?? "");
  const singleForm = () =>
    structured === "off" ||
    (structured === "auto" && singleFormClients.includes(client().outer));
  // Through the gateway, images become files unless the client behind it renders them (an
  // Executor script would otherwise see base64 text).
  const imageFiles = () =>
    images === "file" ||
    (images === "auto" &&
      client().gateway &&
      !imageClients.includes(client().outer));
  const tools = new Map<string, Tool>();
  const files = new ImageFiles();
  // Text blocks too large for a model: a resource link, or a file for gateway sessions
  // (docs/features/protocol.md, items 10–13).
  const links = new ResultLinks(server);

  // tools/list follows initialize: once the client is known, a single-form client is listed
  // without output schemas (the SDK reads them live, so no list_changed is needed).
  const initialized = server.server.oninitialized;
  server.server.oninitialized = () => {
    initialized?.();
    if (singleForm())
      for (const tool of tools.values()) {
        tool.outputSchema = undefined;
        tool.outputSchemaJson = undefined;
      }
  };

  async function shape(name: string, result: unknown) {
    if (!result || typeof result !== "object") return result;
    let shaped = result as Result;
    if (
      imageFiles() &&
      shaped.content?.some((item) => item?.type === "image")
    ) {
      const content: Content[] = [];
      for (const item of shaped.content)
        content.push(
          ...(item?.type === "image" ? await files.save(item) : [item]),
        );
      shaped = { ...shaped, content };
    }
    shaped = (await links.apply(
      name,
      shaped,
      imageFiles() ? (text) => files.saveText(text) : undefined,
    )) as Result;
    // Only for tools without a published schema: the SDK rejects a schema without the field.
    if (
      singleForm() &&
      "structuredContent" in shaped &&
      !tools.get(name)?.outputSchema
    ) {
      const { structuredContent: _, ...single } = shaped;
      shaped = single;
    }
    return shaped;
  }

  const register = server.registerTool.bind(server) as (
    name: string,
    config: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
  ) => ReturnType<typeof server.registerTool>;
  server.registerTool = ((
    name: string,
    config: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown,
  ) => {
    const published =
      structured === "off" ? { ...config, outputSchema: undefined } : config;
    const tool = register(name, published, async (...args: unknown[]) =>
      shape(name, await handler(...args)),
    );
    tools.set(name, tool as unknown as Tool);
    return tool;
  }) as unknown as typeof server.registerTool;
  return { structured, images };
}

/**
 * Images saved for the gateway: one private directory per server process under the gateway
 * directory, removed when the process exits; files expire after 30 minutes and abandoned
 * session directories are swept once they are that old.
 */
class ImageFiles {
  private readonly root = resolve(
    process.env.MACOS_COMPUTER_USE_GATEWAY_DIR ??
      resolve(dirname(fileURLToPath(import.meta.url)), "../build/gateway"),
    "images",
  );
  private readonly directory = resolve(
    this.root,
    process.env.MACOS_COMPUTER_USE_TASK_ID ?? randomUUID(),
  );
  private count = 0;
  private ready = false;

  /** A large text result for a gateway session, in the same private directory as its images. */
  async saveText(text: string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.onExit();
    const path = resolve(
      this.directory,
      `result-${Date.now()}-${++this.count}.txt`,
    );
    await writeFile(path, text, { mode: 0o600, flag: "wx" });
    void this.sweep();
    return {
      path,
      bytes: Buffer.byteLength(text),
      expiresInSeconds: imageTtlMs / 1000,
    };
  }
  private onExit() {
    if (this.ready) return;
    process.once("exit", () => {
      rmSync(this.directory, { recursive: true, force: true });
    });
    this.ready = true;
  }

  async save(item: Content): Promise<Content[]> {
    const bytes = Buffer.from(item.data ?? "", "base64");
    const mimeType = item.mimeType ?? "application/octet-stream";
    try {
      let size: { width?: number; height?: number } = {};
      try {
        const info = validateImage(bytes);
        size = { width: info.width, height: info.height };
      } catch {}
      // Every time: another session's sweep may have removed this directory once its files
      // expired.
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      this.onExit();
      const extension =
        { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif" }[
          mimeType
        ] ?? "img";
      const path = resolve(
        this.directory,
        `image-${Date.now()}-${++this.count}.${extension}`,
      );
      await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      void this.sweep();
      return [
        {
          type: "text",
          text: JSON.stringify({
            imageFile: {
              path,
              mimeType,
              bytes: bytes.length,
              ...size,
              expiresInSeconds: imageTtlMs / 1000,
            },
          }),
        } as Content,
      ];
    } catch (error) {
      return [
        item,
        {
          type: "text",
          text: JSON.stringify({
            imageFileError: `The image could not be saved (${error instanceof Error ? error.message : String(error)}); it is returned inline.`,
          }),
        } as Content,
      ];
    }
  }

  /** Removes this session's expired files and sessions that ended without cleanup. */
  private async sweep() {
    const now = Date.now();
    for (const entry of await readdir(this.root).catch(() => [])) {
      const path = resolve(this.root, entry);
      const info = await lstat(path).catch(() => undefined);
      if (!info) continue;
      if (path === this.directory) {
        for (const file of await readdir(path).catch(() => [])) {
          const filePath = resolve(path, file);
          const stat = await lstat(filePath).catch(() => undefined);
          if (stat && now - stat.mtimeMs > imageTtlMs)
            await rm(filePath, { force: true });
        }
      } else if (info.isDirectory() && now - info.mtimeMs > imageTtlMs)
        await rm(path, { recursive: true, force: true });
    }
  }
}
