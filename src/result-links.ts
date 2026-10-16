// Result links (docs/features/protocol.md, items 10–13): a text block too large for a model's
// context is replaced by its head, a note on how to narrow the request, and a resource_link to the
// whole text, served by this server. Gateway sessions cannot read resources through the gateway,
// so they get the whole text as a file instead. structuredContent is never shortened.
import { randomUUID } from "node:crypto";
import {
  type McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";

const headChars = 12000;
const maxEntries = 32;
const maxBytes = 64 * 1024 * 1024;
const ttlMs = 30 * 60 * 1000;
const scheme = "macos-computer-use://results/";

/** MACOS_COMPUTER_USE_RESULT_LINK_CHARS: characters above which a text block is linked; 0 = never. */
export function linkThreshold(
  value = process.env.MACOS_COMPUTER_USE_RESULT_LINK_CHARS,
) {
  if (value === undefined || value === "") return 60000;
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 0 ||
    (parsed > 0 && parsed < headChars * 2)
  )
    throw new Error(
      `MACOS_COMPUTER_USE_RESULT_LINK_CHARS must be 0 or an integer of at least ${headChars * 2} (got ${JSON.stringify(value)})`,
    );
  return parsed;
}

/** The first `limit` characters, ended at a line break when one is near, never inside a surrogate pair. */
export function head(text: string, limit = headChars) {
  let cut = text.slice(0, limit);
  const newline = cut.lastIndexOf("\n");
  if (newline > limit / 2) cut = cut.slice(0, newline);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

type Entry = { text: string; name: string; at: number; bytes: number };
type Content = { type: string; text?: string; [key: string]: unknown };
type Result = { content?: Content[]; [key: string]: unknown };
export type SaveText = (
  text: string,
) => Promise<{ path: string; bytes: number; expiresInSeconds: number }>;

export class ResultLinks {
  readonly threshold = linkThreshold();
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  constructor(server: McpServer) {
    server.registerResource(
      "results",
      new ResourceTemplate(`${scheme}{id}`, {
        list: () => {
          this.expire();
          return {
            resources: [...this.entries].map(([id, entry]) => ({
              uri: `${scheme}${id}`,
              name: entry.name,
              mimeType: "text/plain",
              size: entry.bytes,
            })),
          };
        },
      }),
      {
        title: "Large tool results",
        description:
          "Whole text of tool results that were too large to return inline; kept 30 minutes.",
        mimeType: "text/plain",
      },
      (uri, variables) => {
        this.expire();
        const id = String(variables.id ?? "");
        const entry = this.entries.get(id);
        if (!entry)
          throw new ResourceNotFoundError(
            `${uri.href} has expired or never existed (results are kept 30 minutes, 32 at most). Call the tool again.`,
          );
        return {
          contents: [
            { uri: uri.href, mimeType: "text/plain", text: entry.text },
          ],
        };
      },
    );
  }

  private expire() {
    const now = Date.now();
    for (const [id, entry] of this.entries)
      if (
        now - entry.at > ttlMs ||
        this.entries.size > maxEntries ||
        this.bytes > maxBytes
      ) {
        this.entries.delete(id);
        this.bytes -= entry.bytes;
      }
  }

  private store(text: string, name: string) {
    const id = randomUUID();
    const bytes = Buffer.byteLength(text);
    this.entries.set(id, { text, name, at: Date.now(), bytes });
    this.bytes += bytes;
    this.expire();
    return { uri: `${scheme}${id}`, bytes };
  }

  /**
   * Shortens every text block of a direct tool's result that exceeds the threshold. `save` writes
   * the whole text to a file (gateway sessions); without it the text is linked as a resource.
   */
  async apply(
    tool: string,
    result: unknown,
    save?: SaveText,
  ): Promise<unknown> {
    if (
      !this.threshold ||
      tool === "js" ||
      !result ||
      typeof result !== "object"
    )
      return result;
    const value = result as Result;
    if (
      !value.content?.some(
        (item) =>
          item?.type === "text" && (item.text?.length ?? 0) > this.threshold,
      )
    )
      return result;
    const content: Content[] = [];
    for (const item of value.content) {
      const text = item?.type === "text" ? (item.text ?? "") : "";
      if (item?.type !== "text" || text.length <= this.threshold) {
        content.push(item);
        continue;
      }
      const shown = head(text);
      const narrow =
        'narrow the request instead: filter "interactive", macos_find, windowId or a lower limit';
      let where: Content[];
      let pointer: string;
      try {
        if (save) {
          const file = await save(text);
          pointer = `in the file ${file.path} (${file.bytes} bytes, kept ${file.expiresInSeconds} s)`;
          where = [
            { type: "text", text: JSON.stringify({ resultFile: file }) },
          ];
        } else {
          const link = this.store(text, `${tool} result`);
          pointer = `at ${link.uri} (read it with your client's MCP resource reader)`;
          where = [
            {
              type: "resource_link",
              uri: link.uri,
              name: `${tool} result`,
              mimeType: "text/plain",
              size: link.bytes,
              description: `The whole ${tool} result (${text.length} characters).`,
            },
          ];
        }
      } catch (error) {
        // Never lose a result: when it cannot be stored it stays inline.
        content.push(item, {
          type: "text",
          text: JSON.stringify({
            resultLinkError: `The large result could not be stored (${error instanceof Error ? error.message : String(error)}); it is returned inline.`,
          }),
        });
        continue;
      }
      content.push(
        {
          type: "text",
          text: `${shown}\n…[${shown.length} of ${text.length} characters shown. The whole text is ${pointer}; or ${narrow}.]`,
        },
        ...where,
      );
    }
    return { ...value, content };
  }
}
