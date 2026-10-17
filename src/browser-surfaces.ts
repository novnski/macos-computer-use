import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CDPSession, ElementHandle, Locator, Page } from "playwright-core";
import { passwordMask } from "./browser-privacy.js";

export type BrowserSession = { page: Page; cdp: Pick<CDPSession, "send"> };
type Run = <T>(fn: (session: BrowserSession) => Promise<T>) => Promise<T>;
type Control = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;
export type ClipboardItem = {
  entries: { mimeType: string; text?: string; base64?: string }[];
  presentationStyle?: "unspecified" | "inline" | "attachment";
};
type Point = { x: number; y: number };
type Keys = { keys?: string[] };
function finite(...values: number[]) {
  if (!values.every(Number.isFinite))
    throw new TypeError("Expected finite coordinates");
}
function key(value: string) {
  return (
    (
      {
        CMD: "Meta",
        META: "Meta",
        COMMAND: "Meta",
        CTRL: "Control",
        CONTROL: "Control",
        ALT: "Alt",
        OPTION: "Alt",
        SHIFT: "Shift",
        ENTER: "Enter",
        RETURN: "Enter",
        ESC: "Escape",
        ESCAPE: "Escape",
        BACKSPACE: "Backspace",
        TAB: "Tab",
        ARROWUP: "ArrowUp",
        ARROWDOWN: "ArrowDown",
        ARROWLEFT: "ArrowLeft",
        ARROWRIGHT: "ArrowRight",
      } as Record<string, string>
    )[value.toUpperCase()] ?? value
  );
}
export function capabilities(
  entries: Record<
    string,
    { description: string; api: object | (() => object) }
  >,
) {
  return {
    async list() {
      return Object.entries(entries).map(([id, item]) => ({
        id,
        description: item.description,
      }));
    },
    async get(id: string) {
      const entry = entries[id];
      if (!entry)
        throw new Error(
          `Unsupported capability ${JSON.stringify(id)}; inspect capabilities.list()`,
        );
      return typeof entry.api === "function" ? entry.api() : entry.api;
    },
  };
}

/** Optional browser surfaces implemented against the selected tab, never the foreground tab. */
export class TabSurfaces {
  private attached = new WeakSet<Page>();
  private dom = new Map<string, ElementHandle>();
  readonly clipboard;
  readonly dev;
  readonly cua;
  readonly dom_cua;
  readonly capabilities;
  readonly content;
  constructor(
    private readonly run: Run,
    private readonly control: Control,
    private readonly saved: (path: string) => void,
  ) {
    this.clipboard = {
      read: async () =>
        (
          (await this.control("MacOSComputerUse.clipboard", {
            operation: "read",
          })) as { items: ClipboardItem[] }
        ).items,
      readText: async () =>
        (
          (await this.control("MacOSComputerUse.clipboard", {
            operation: "readText",
          })) as { text: string }
        ).text,
      write: async (items: ClipboardItem[]) => {
        validateClipboard(items);
        await this.control("MacOSComputerUse.clipboard", {
          operation: "write",
          items,
        });
      },
      writeText: async (text: string) => {
        if (typeof text !== "string")
          throw new TypeError("Clipboard text must be a string");
        validateClipboard([{ entries: [{ mimeType: "text/plain", text }] }]);
        await this.control("MacOSComputerUse.clipboard", {
          operation: "writeText",
          text,
        });
      },
    };
    this.dev = {
      logs: async (
        options: { filter?: string; levels?: string[]; limit?: number } = {},
      ) => {
        const limit = options.limit ?? 100;
        if (!Number.isInteger(limit) || limit < 0 || limit > 1000)
          throw new TypeError("Log limit must be an integer from 0 to 1000");
        return (
          (await this.control("MacOSComputerUse.logs", {
            ...options,
            limit,
          })) as {
            logs: unknown[];
          }
        ).logs;
      },
    };
    this.cua = {
      click: (options: Point & { button?: number; keypress?: string[] }) =>
        this.coordinateClick(options, 1),
      double_click: (
        options: Point & { button?: number; keypress?: string[] },
      ) => this.coordinateClick(options, 2),
      move: (options: Point & Keys) =>
        this.run(async ({ page }) => {
          finite(options.x, options.y);
          await this.modifiers(page, options.keys, () =>
            page.mouse.move(options.x, options.y),
          );
        }),
      drag: (options: { path: Point[]; keys?: string[] }) =>
        this.run(async ({ page }) => {
          if (
            !Array.isArray(options.path) ||
            options.path.length < 2 ||
            options.path.length > 1000
          )
            throw new TypeError("Drag requires 2 to 1000 points");
          for (const p of options.path) finite(p.x, p.y);
          await this.modifiers(page, options.keys, async () => {
            await page.mouse.move(options.path[0].x, options.path[0].y);
            await page.mouse.down();
            try {
              for (const p of options.path.slice(1))
                await page.mouse.move(p.x, p.y);
            } finally {
              await page.mouse.up();
            }
          });
        }),
      scroll: (
        options: Point & {
          scrollX: number;
          scrollY: number;
          keypress?: string[];
        },
      ) =>
        this.run(async ({ page }) => {
          finite(options.x, options.y, options.scrollX, options.scrollY);
          await this.modifiers(page, options.keypress, async () => {
            await page.mouse.move(options.x, options.y);
            await page.mouse.wheel(options.scrollX, options.scrollY);
          });
        }),
      keypress: (options: { keys: string[] }) =>
        this.run(async ({ page }) => {
          if (
            !Array.isArray(options.keys) ||
            !options.keys.length ||
            !options.keys.every((k) => typeof k === "string" && k)
          )
            throw new TypeError("Expected a nonempty keys array");
          await page.keyboard.press(options.keys.map(key).join("+"));
        }),
      type: (options: { text: string }) =>
        this.run(async ({ page }) => {
          if (typeof options.text !== "string")
            throw new TypeError("Expected text");
          await page.keyboard.insertText(options.text);
        }),
      downloadMedia: (options: Point & { timeoutMs?: number }) =>
        this.run(async ({ page, cdp }) => {
          finite(options.x, options.y);
          const source = await page.evaluate(({ x, y }) => {
            const element = document.elementFromPoint(x, y);
            const media = element?.closest("img,video,audio,a") as
              | HTMLImageElement
              | HTMLMediaElement
              | HTMLAnchorElement
              | null;
            return (
              media &&
              ("currentSrc" in media
                ? media.currentSrc || media.src
                : media.href)
            );
          }, options);
          if (!source)
            throw new Error("No media resource at the supplied coordinate");
          this.saved(await this.saveResource(page, cdp, source));
        }),
    };
    this.dom_cua = {
      get_visible_dom: () => this.snapshot(),
      click: (options: { node_id: string }) =>
        this.nodeAction(options.node_id, (node) =>
          node.click({ timeout: 1000 }),
        ),
      double_click: (options: { node_id: string }) =>
        this.nodeAction(options.node_id, (node) =>
          node.dblclick({ timeout: 1000 }),
        ),
      keypress: this.cua.keypress,
      type: this.cua.type,
      scroll: (options: { node_id?: string; x: number; y: number }) =>
        this.run(async ({ page }) => {
          finite(options.x, options.y);
          if (options.node_id)
            await this.nodeAction(options.node_id, (node) =>
              node.evaluate(
                (element, delta) =>
                  (element as Element).scrollBy(delta.x, delta.y),
                options,
              ),
            );
          else await page.mouse.wheel(options.x, options.y);
        }),
      downloadMedia: (options: { node_id: string; timeoutMs?: number }) =>
        this.nodeAction(options.node_id, async (node) => {
          const source = await node.evaluate((element) => {
            const media = (element as Element).closest("img,video,audio,a") as
              | HTMLImageElement
              | HTMLMediaElement
              | HTMLAnchorElement
              | null;
            return (
              media &&
              ("currentSrc" in media
                ? media.currentSrc || media.src
                : media.href)
            );
          });
          if (!source)
            throw new Error("DOM node has no downloadable media resource");
          await this.run(async ({ page, cdp }) => {
            this.saved(await this.saveResource(page, cdp, source));
          });
        }),
    };
    this.capabilities = capabilities({
      cdp: {
        description:
          "Tab-scoped CDP commands and a bounded event buffer, bound to the current web origin.",
        api: () => {
          const binding: { origin?: string } = {};
          return {
            documentation: async () =>
              "send(method, params?, options?) and readEvents({afterSequence?,limit?,methods?,timeoutMs?}). Only this tab is supported; child-target selectors are unavailable. Navigation to another origin invalidates this capability binding.",
            send: (
              method: string,
              params: Record<string, unknown> = {},
              options: { target?: unknown } = {},
            ) =>
              this.run(async ({ page, cdp }) => {
                this.checkOrigin(page, binding);
                if (options.target)
                  throw new Error(
                    "Child-target CDP is unavailable; select a frame with Playwright",
                  );
                if (
                  !/^(Accessibility|CSS|DOM|DOMSnapshot|Emulation|Input|Log|Network|Page|Runtime)\./.test(
                    method,
                  )
                )
                  throw new Error(
                    "CDP command is outside this tab's supported domains",
                  );
                if (
                  method === "Page.navigate" &&
                  new URL(String(params.url), page.url()).origin !==
                    binding.origin
                )
                  throw new Error(
                    "CDP navigation must retain the bound origin; use tab.goto for normal navigation",
                  );
                return cdp.send(
                  method as Parameters<CDPSession["send"]>[0],
                  params,
                );
              }),
            readEvents: (
              options: {
                afterSequence?: number;
                limit?: number;
                methods?: string[];
                timeoutMs?: number;
                target?: unknown;
              } = {},
            ) =>
              this.run(async ({ page }) => {
                this.checkOrigin(page, binding);
                if (options.target)
                  throw new Error("Child-target CDP events are unavailable");
                return this.control("MacOSComputerUse.events", options);
              }),
          };
        },
      },
    });
    this.content = {
      exportGsuite: (type: "pdf" | "md" | "xlsx" | "csv" | "docx" | "pptx") =>
        this.run(async ({ page, cdp }) => {
          const url = new URL(page.url());
          const match = url.pathname.match(
            /^\/(document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)\//,
          );
          if (
            url.protocol !== "https:" ||
            url.hostname !== "docs.google.com" ||
            !match
          )
            throw new Error(
              "Expected an open Google Docs, Sheets, or Slides document",
            );
          const formats: Record<string, string[]> = {
            document: ["pdf", "md", "docx"],
            spreadsheets: ["pdf", "xlsx", "csv"],
            presentation: ["pdf", "pptx"],
          };
          if (!formats[match[1]].includes(type))
            throw new Error(
              `Export type ${type} is unsupported for ${match[1]}`,
            );
          const exportUrl = `https://docs.google.com/${match[1]}/d/${match[2]}/export${match[1] === "presentation" ? `/${type}` : `?format=${type}`}`;
          return this.saveResource(page, cdp, exportUrl, type);
        }),
      exportYouTubeTranscript: () =>
        this.run(async ({ page }) => {
          const url = new URL(page.url());
          if (
            url.protocol !== "https:" ||
            !["youtube.com", "www.youtube.com"].includes(url.hostname) ||
            url.pathname !== "/watch"
          )
            throw new Error("Expected an HTTPS YouTube watch page");
          const text = await page
            .locator("ytd-transcript-segment-renderer")
            .allTextContents();
          if (!text.length)
            throw new Error(
              "No visible transcript is loaded. Open Show transcript on the page, then retry.",
            );
          return this.save(Buffer.from(text.join("\n")), "txt");
        }),
    };
  }
  bind(page: Page) {
    if (this.attached.has(page)) return;
    this.attached.add(page);
    page.on("dialog", () => {}); // Hold dialogs for explicit getJsDialog/accept/dismiss.
  }
  elementInfo(options: Point & { includeNonInteractable?: boolean }) {
    finite(options.x, options.y);
    return this.run(async ({ page }) =>
      page.evaluate(({ x, y, includeNonInteractable }) => {
        const result = [];
        for (const element of document.elementsFromPoint(x, y)) {
          if (element.hasAttribute("data-macos-computer-use-probe")) continue;
          if (
            !includeNonInteractable &&
            !element.matches(
              "a,button,input,textarea,select,summary,[role],[contenteditable=true],[tabindex]",
            )
          )
            continue;
          const rect = element.getBoundingClientRect();
          const tagName = element.tagName.toLowerCase();
          const testId = element.getAttribute("data-testid");
          const candidates: string[] = [];
          if (testId)
            candidates.push(`[data-testid=${JSON.stringify(testId)}]`);
          if (element.id) candidates.push(`#${CSS.escape(element.id)}`);
          const ariaName =
            element.getAttribute("aria-label") ||
            (element as HTMLInputElement).labels?.[0]?.textContent?.trim() ||
            element.textContent?.trim().slice(0, 160) ||
            null;
          if (element.getAttribute("aria-label"))
            candidates.push(
              `${tagName}[aria-label=${JSON.stringify(ariaName)}]`,
            );
          candidates.push(tagName);
          const implicit: Record<string, string> = {
            button: "button",
            a: "link",
            textarea: "textbox",
            select: "combobox",
          };
          const type = (element as HTMLInputElement).type;
          const role =
            element.getAttribute("role") ||
            implicit[tagName] ||
            (tagName === "input"
              ? type === "checkbox"
                ? "checkbox"
                : type === "radio"
                  ? "radio"
                  : "textbox"
              : null);
          const visibleText =
            type === "password"
              ? "[secure]"
              : ((element as HTMLInputElement).value ??
                element.textContent?.trim().slice(0, 240) ??
                null);
          result.push({
            tagName,
            role,
            ariaName,
            testId,
            visibleText,
            preview: `<${tagName}${element.id ? ` id=${JSON.stringify(element.id)}` : ""}> ${visibleText ?? ""}`,
            boundingBox: {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            },
            selector: { primary: candidates[0], candidates },
          });
        }
        return result;
      }, options),
    );
  }
  elementScreenshot(options: Point & { includeNonInteractable?: boolean }) {
    return this.run(async ({ page }) => {
      const targets = await this.elementInfo(options);
      const token = randomUUID();
      await page.evaluate(
        ({ targets, point, token }) => {
          const layer = document.createElement("div");
          layer.setAttribute("data-macos-computer-use-probe", token);
          Object.assign(layer.style, {
            position: "fixed",
            inset: "0",
            pointerEvents: "none",
            zIndex: "2147483647",
          });
          for (const target of targets) {
            const box = document.createElement("div"),
              rect = target.boundingBox;
            Object.assign(box.style, {
              position: "absolute",
              left: `${rect.x}px`,
              top: `${rect.y}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              border: "2px solid #d600a9",
              boxSizing: "border-box",
            });
            layer.appendChild(box);
          }
          const marker = document.createElement("div");
          Object.assign(marker.style, {
            position: "absolute",
            left: `${point.x - 4}px`,
            top: `${point.y - 4}px`,
            width: "8px",
            height: "8px",
            background: "#d600a9",
            borderRadius: "50%",
          });
          layer.appendChild(marker);
          document.documentElement.appendChild(layer);
        },
        { targets, point: options, token },
      );
      try {
        return new Uint8Array(
          await page.screenshot({ type: "png", ...passwordMask(page) }),
        );
      } finally {
        await page
          .evaluate(
            (token) =>
              document
                .querySelector(`[data-macos-computer-use-probe="${token}"]`)
                ?.remove(),
            token,
          )
          .catch(() => {});
      }
    });
  }
  downloadLocator(locator: Locator, _options: { timeoutMs?: number } = {}) {
    return this.run(async ({ page, cdp }) => {
      if ((await locator.count()) !== 1)
        throw new Error("Media locator must match exactly one element");
      const source = await locator.evaluate((element) => {
        const media = element.closest("img,video,audio,a") as
          | HTMLImageElement
          | HTMLMediaElement
          | HTMLAnchorElement
          | null;
        return (
          media &&
          ("currentSrc" in media ? media.currentSrc || media.src : media.href)
        );
      });
      if (!source) throw new Error("Locator has no media resource");
      this.saved(await this.saveResource(page, cdp, source));
    });
  }
  async getJsDialog() {
    return this.run(async () => {
      const { dialog } = (await this.control(
        "MacOSComputerUse.dialog",
        {},
      )) as {
        dialog?: {
          id: string;
          type: string;
          message: string;
          defaultValue: string;
        };
      };
      if (!dialog) return undefined;
      const resolveDialog = (accept: boolean, text?: string) =>
        this.control("MacOSComputerUse.resolveDialog", {
          id: dialog.id,
          accept,
          text,
        });
      return {
        type: dialog.type,
        message: dialog.message,
        defaultValue: dialog.defaultValue,
        dismiss: () => resolveDialog(false),
        ...(["confirm", "prompt"].includes(dialog.type)
          ? { accept: (text?: string) => resolveDialog(true, text) }
          : {}),
      };
    });
  }
  private checkOrigin(page: Page, binding: { origin?: string }) {
    const url = new URL(page.url());
    if (!["https:", "http:"].includes(url.protocol))
      throw new Error("CDP capability requires an HTTP or HTTPS tab");
    binding.origin ??= url.origin;
    if (url.origin !== binding.origin)
      throw new Error(
        "CDP origin changed; get a new cdp capability before continuing",
      );
  }
  private async modifiers<T>(
    page: Page,
    keys: string[] = [],
    action: () => Promise<T>,
  ) {
    const held: string[] = [];
    const normalized = keys.map(key);
    if (
      normalized.some((k) => !["Alt", "Control", "Meta", "Shift"].includes(k))
    )
      throw new TypeError("Expected modifier keys only");
    try {
      for (const k of new Set(normalized)) {
        await page.keyboard.down(k);
        held.push(k);
      }
      return await action();
    } finally {
      for (const k of held.reverse()) await page.keyboard.up(k);
    }
  }
  private coordinateClick(
    options: Point & { button?: number; keypress?: string[] },
    clickCount: number,
  ) {
    return this.run(async ({ page, cdp }) => {
      finite(options.x, options.y);
      const button = (
        { 1: "left", 2: "middle", 3: "right", 4: "back", 5: "forward" } as const
      )[options.button ?? (1 as 1)];
      if (!button)
        throw new TypeError(
          "Button must be 1-left, 2-middle, 3-right, 4-back, or 5-forward",
        );
      await this.modifiers(page, options.keypress, async () => {
        if (button === "back" || button === "forward") {
          for (const type of ["mousePressed", "mouseReleased"] as const)
            await cdp.send("Input.dispatchMouseEvent", {
              type,
              x: options.x,
              y: options.y,
              button,
              clickCount,
            });
        } else
          await page.mouse.click(options.x, options.y, { button, clickCount });
      });
    });
  }
  private snapshot() {
    return this.run(async ({ page }) => {
      await Promise.allSettled(
        [...this.dom.values()].map((node) => node.dispose()),
      );
      this.dom.clear();
      const generation = randomUUID();
      const frames = [];
      let remaining = 600;
      for (const [frameIndex, frame] of page.frames().entries()) {
        const list = await frame.evaluateHandle((limit) => {
          const found: Element[] = [];
          const walk = (root: Document | ShadowRoot) => {
            for (const element of root.querySelectorAll("*")) {
              if (found.length >= limit) break;
              const rect = element.getBoundingClientRect(),
                style = getComputedStyle(element);
              const visible =
                rect.width > 0 &&
                rect.height > 0 &&
                rect.bottom > 0 &&
                rect.right > 0 &&
                rect.top < innerHeight &&
                rect.left < innerWidth &&
                style.visibility !== "hidden" &&
                style.display !== "none";
              if (
                visible &&
                element.matches(
                  "a,button,input,textarea,select,summary,[role],[contenteditable=true],[tabindex],img,video,audio,h1,h2,h3,p,label",
                )
              )
                found.push(element);
              if (element.shadowRoot) walk(element.shadowRoot);
            }
          };
          walk(document);
          return found;
        }, remaining);
        const info = await list.evaluate((nodes) =>
          nodes.map((element) => ({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role"),
            name: (
              element.getAttribute("aria-label") ||
              element.getAttribute("alt") ||
              (element.textContent ?? "").trim()
            ).slice(0, 240),
            ...(element instanceof HTMLInputElement
              ? {
                  value:
                    element.type === "password"
                      ? "[secure]"
                      : element.value.slice(0, 240),
                }
              : {}),
          })),
        );
        const handles = await list.getProperties();
        const nodes = [];
        for (const [index, data] of info.entries()) {
          const node = handles.get(String(index))?.asElement();
          if (!node) continue;
          const id = `${generation}:${frameIndex}:${index}`;
          this.dom.set(id, node);
          nodes.push({ node_id: id, ...data });
        }
        await list.dispose();
        remaining -= nodes.length;
        frames.push({ url: frame.url(), nodes });
        if (remaining <= 0) break;
      }
      return { generation, frames, truncated: remaining <= 0 };
    });
  }
  private nodeAction<T>(
    id: string,
    action: (node: ElementHandle) => Promise<T>,
  ) {
    return this.run(async () => {
      const node = this.dom.get(id);
      if (
        !node ||
        !(await node
          .evaluate((element) => element.isConnected)
          .catch(() => false))
      )
        throw new Error("DOM node is stale; call get_visible_dom again");
      if (!(await node.isVisible()))
        throw new Error("DOM node is no longer visible");
      return action(node);
    });
  }
  private async save(data: Buffer, extension: string) {
    if (!data.length || data.length > 16 * 1024 * 1024)
      throw new Error("Export must contain 1 byte to 16 MiB");
    const directory = resolve(
      process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR ??
        resolve("artifacts", "downloads"),
    );
    await mkdir(directory, { recursive: true });
    const path = resolve(
      directory,
      `${randomUUID()}.${extension.replace(/[^a-z0-9]/gi, "") || "bin"}`,
    );
    await writeFile(path, data, { flag: "wx" });
    return path;
  }
  private async saveResource(
    page: Page,
    cdp: BrowserSession["cdp"],
    source: string,
    extension?: string,
  ) {
    const url = new URL(source, page.url());
    if (!["https:", "http:", "data:", "blob:"].includes(url.protocol))
      throw new Error("Unsupported media URL scheme");
    let data: Buffer | undefined;
    if (url.protocol === "http:" || url.protocol === "https:") {
      const tree = await cdp.send("Page.getResourceTree");
      try {
        const content = await cdp.send("Page.getResourceContent", {
          frameId: tree.frameTree.frame.id,
          url: url.href,
        });
        data = Buffer.from(
          content.content,
          content.base64Encoded ? "base64" : "utf8",
        );
      } catch {
        /* A resource not already loaded is fetched in its selected page context. */
      }
    }
    if (!data) {
      const base64 = await page.evaluate(async (url) => {
        const response = await fetch(url, { credentials: "include" });
        if (!response.ok) throw new Error(`Export HTTP ${response.status}`);
        const limit = 16 * 1024 * 1024;
        if (Number(response.headers.get("content-length")) > limit)
          throw new Error("Export exceeds 16 MiB");
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Export response has no body");
        const parts: Uint8Array[] = [];
        let length = 0;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          length += part.value.length;
          if (length > limit) {
            await reader.cancel();
            throw new Error("Export exceeds 16 MiB");
          }
          parts.push(part.value);
        }
        let binary = "";
        for (const part of parts)
          for (let i = 0; i < part.length; i += 32768)
            binary += String.fromCharCode(...part.subarray(i, i + 32768));
        return btoa(binary);
      }, url.href);
      data = Buffer.from(base64, "base64");
    }
    return this.save(
      data,
      extension ?? url.pathname.match(/\.([a-zA-Z0-9]{1,8})$/)?.[1] ?? "bin",
    );
  }
}

function validateClipboard(items: ClipboardItem[]) {
  if (!Array.isArray(items) || items.length > 16)
    throw new TypeError(
      "The system clipboard supports up to 16 items containing typed representations",
    );
  let size = 0;
  for (const item of items) {
    if (!Array.isArray(item.entries) || !item.entries.length)
      throw new TypeError("Clipboard item requires entries");
    const types = new Set<string>();
    for (const entry of item.entries) {
      if (
        !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(
          entry.mimeType,
        ) ||
        types.has(entry.mimeType)
      )
        throw new TypeError(
          "Clipboard requires distinct valid MIME representations",
        );
      types.add(entry.mimeType);
      if (
        (typeof entry.text === "string") ===
        (typeof entry.base64 === "string")
      )
        throw new TypeError(
          "Supply exactly one of text or base64 per clipboard entry",
        );
      if (
        entry.base64 !== undefined &&
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          entry.base64,
        )
      )
        throw new TypeError("Malformed clipboard base64");
      if (entry.mimeType === "image/png" && entry.base64 === undefined)
        throw new TypeError("PNG clipboard content must be base64");
      size += Buffer.byteLength(entry.text ?? entry.base64 ?? "");
    }
  }
  // Clipboard bytes travel between the native host and service, outside Chrome native messaging.
  if (
    size > 12 * 1024 * 1024 ||
    Buffer.byteLength(JSON.stringify(items)) > 12 * 1024 * 1024
  )
    throw new TypeError("Encoded clipboard payload exceeds 12 MiB");
}
