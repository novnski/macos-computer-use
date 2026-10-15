import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Browser,
  type CDPSession,
  chromium,
  type ElementHandle,
  type Page,
} from "playwright-core";
import WebSocket from "ws";
import type { Output } from "./cua.js";

type Endpoint = {
  id: string;
  pid: number;
  browserPid?: number;
  port: number;
  token: string;
  name: string;
};
type TabInfo = {
  id: string;
  providerTabId: string;
  browserId: string;
  title: string;
  url: string;
};
type Options = { emit?: boolean; disableDiffing?: boolean };
type Vec2 = [number, number];
const directory = join(homedir(), "Library/Caches/desktop-use-mcp/browsers");
export const taskId = process.env.DESKTOP_USE_TASK_ID ?? randomUUID();
export async function endBrowserTask() {
  await Promise.allSettled(
    (await endpoints()).map((endpoint) => rpc(endpoint, "DesktopUse.endTask")),
  );
}
const doc =
  "Browser tabs expose getAXState, getScreenshot, getAXStateAndScreenshot, click, drag, scroll, selectText, setValue, performSecondaryAction, paste, pressKey, typeText, goto, back, forward, reload, close, markDeliverable, and markHandoff. Numeric targets come from the latest AX tree. Coordinates are viewport CSS pixels. tab.playwright provides Playwright Page methods and locators, including getByRole/getByText/getByLabel/locator/evaluate; tab.playwright.domSnapshot() returns an ARIA snapshot. Browser actions target the selected tab without activating it unless requested. Read state after actions; never blindly replay uncertain inputs.";

async function endpoints(): Promise<Endpoint[]> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const result: Endpoint[] = [];
  for (const name of names.filter((value) => value.endsWith(".json"))) {
    try {
      const path = join(directory, name);
      const metadata = await stat(path);
      if (metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0)
        continue;
      const value = JSON.parse(await readFile(path, "utf8")) as Endpoint;
      if (
        !value.id ||
        !Number.isInteger(value.port) ||
        value.port < 1 ||
        value.port > 65535 ||
        !/^[a-f0-9]{64}$/.test(value.token)
      )
        continue;
      process.kill(value.pid, 0);
      result.push(value);
    } catch {
      /* Stale registry entries are not live connections. */
    }
  }
  return result;
}
function rpc(
  endpoint: Endpoint,
  method: string,
  params: Record<string, unknown> = {},
  tabId?: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${endpoint.port}/${tabId ? `?tabId=${tabId}` : ""}`,
      {
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "x-desktop-use-task": taskId,
        },
      },
    );
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Browser extension request timed out"));
    }, 10000);
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result ?? {});
    });
    ws.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

type Connection = {
  browser: Browser;
  page: Page;
  cdp: Pick<CDPSession, "send">;
};
const backgroundRefusal =
  "background_work_refused: the cell that started this work already returned, so it may not act on tabs. Await actions inside a cell.";
const interrupted =
  "The browser connection closed during this action (computer use was paused or the browser disconnected). Its outcome is unknown: observe the tab before deciding what to do, and do not replay automatically.";

class BrowserTab {
  readonly id: string;
  readonly playwright: Page & { domSnapshot(): Promise<string> };
  private nodes = new Map<number, number>();
  private previous?: string;
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  constructor(
    info: TabInfo,
    private readonly connect: () => Promise<Connection>,
    private readonly emit: (output: Output) => void,
    private readonly control: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>,
    private readonly allowed?: () => boolean,
  ) {
    this.id = info.id;
    // Follows the current page, which changes when the connection is re-established. A page from
    // an interrupted connection is never used: nothing queued on it may run after a reconnect.
    this.playwright = new Proxy({} as Page, {
      get: (_target, key) => {
        const connection = this.connection;
        if (!connection)
          throw new Error("Tab is not connected; call a tab method first.");
        if (!connection.browser.isConnected() || connection.page.isClosed())
          throw new Error(
            "The tab's browser connection was interrupted (pause or browser helper restart). Call a tab method such as await tab.getAXState() to reconnect, then use tab.playwright again; locators created earlier stay closed and nothing is replayed.",
          );
        this.permit();
        const page = connection.page;
        if (key === "domSnapshot")
          return () => page.locator("body").ariaSnapshot();
        const value = Reflect.get(page, key);
        return typeof value === "function" ? value.bind(page) : value;
      },
    }) as Page & { domSnapshot(): Promise<string> };
  }
  /** The live page; reconnects after the user paused computer use or the browser restarted. */
  private async session(): Promise<Connection> {
    const current = this.connection;
    if (current?.browser.isConnected() && !current.page.isClosed())
      return current;
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    try {
      this.connection = await this.connecting;
    } catch (error) {
      throw new Error(
        `Browser tab is not reachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return this.connection;
  }
  private permit() {
    if (this.allowed && !this.allowed()) throw new Error(backgroundRefusal);
  }
  private async guard<T>(run: (session: Connection) => Promise<T>): Promise<T> {
    this.permit();
    const session = await this.session();
    try {
      return await run(session);
    } catch (error) {
      if (!session.browser.isConnected()) throw new Error(interrupted);
      throw error;
    }
  }
  async getAXState(options: Options = {}): Promise<string> {
    return this.guard(async ({ page, cdp }) => {
      const result = await cdp.send("Accessibility.getFullAXTree");
      this.nodes.clear();
      const rows: string[] = [];
      for (const node of result.nodes) {
        if (node.ignored) continue;
        const index = rows.length;
        if (node.backendDOMNodeId) this.nodes.set(index, node.backendDOMNodeId);
        const role = node.role?.value ?? "unknown";
        const name = String(node.name?.value ?? "");
        const value =
          role === "textbox" &&
          node.properties?.some(
            (item) => String(item.name) === "protected" && item.value.value,
          )
            ? "[REDACTED]"
            : String(node.value?.value ?? "");
        rows.push(
          `[${index}] ${role} ${JSON.stringify(name)}${value ? ` value=${JSON.stringify(value)}` : ""}`,
        );
        if (rows.length >= 1500) {
          rows.push("[Tree truncated]");
          break;
        }
      }
      const full = `Tab ${this.id}: ${await page.title()}\n${page.url()}\n${rows.join("\n")}`;
      let text = full;
      if (this.previous && !options.disableDiffing) {
        const before = new Set(this.previous.split("\n"));
        const after = new Set(full.split("\n"));
        const changes = [
          ...[...before]
            .filter((line) => !after.has(line))
            .map((line) => `- ${line}`),
          ...[...after]
            .filter((line) => !before.has(line))
            .map((line) => `+ ${line}`),
        ];
        text = changes.length
          ? changes.join("\n")
          : "No accessibility changes.";
      }
      this.previous = full;
      if (options.emit !== false) this.emit({ type: "text", text });
      return text;
    });
  }
  async getScreenshot(options: Options = {}): Promise<Uint8Array> {
    return this.guard(async ({ page }) => {
      // The activity cursor is page content; keep it out of the agent's image.
      const toggle = (hidden: boolean) =>
        page
          .evaluate((hidden) => {
            const cursor = document.querySelector<HTMLElement>(
              "[data-desktop-use-cursor]",
            );
            if (cursor) cursor.style.visibility = hidden ? "hidden" : "";
          }, hidden)
          .catch(() => {});
      await toggle(true);
      let data: Buffer;
      try {
        data = await page.screenshot({ type: "png" });
      } finally {
        await toggle(false);
      }
      if (options.emit !== false)
        this.emit({
          type: "image",
          mimeType: "image/png",
          data: data.toString("base64"),
        });
      return new Uint8Array(data);
    });
  }
  async getAXStateAndScreenshot(options: Options = {}) {
    return {
      state: await this.getAXState(options),
      screenshot: await this.getScreenshot(options),
    };
  }
  private async element(
    { page, cdp }: Connection,
    index: number,
  ): Promise<ElementHandle<HTMLElement>> {
    const backendNodeId = this.nodes.get(index);
    if (!backendNodeId)
      throw new Error(
        "Unknown or non-DOM AX index; call getAXState and select a fresh target.",
      );
    const { object } = await cdp.send("DOM.resolveNode", {
      backendNodeId,
    });
    if (!object.objectId)
      throw new Error("AX element no longer resolves; observe again.");
    const key = `__desktop_use_${randomUUID().replaceAll("-", "")}`;
    await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function(key){globalThis[key]=this;}",
      arguments: [{ value: key }],
      returnByValue: true,
    });
    try {
      const handle = await page.evaluateHandle((key) => {
        const root = globalThis as unknown as Record<string, unknown>;
        const value = root[key];
        delete root[key];
        return value;
      }, key);
      const element = handle.asElement();
      if (!element) {
        await handle.dispose();
        throw new Error("AX node is not an element");
      }
      return element as ElementHandle<HTMLElement>;
    } finally {
      await cdp.send("Runtime.releaseObject", {
        objectId: object.objectId,
      });
    }
  }
  async click(
    target: number | Vec2,
    options: {
      mouseButton?: string;
      clickCount?: number;
      key?: string;
      durationMs?: number;
    } = {},
  ) {
    const buttons: Record<string, "left" | "right" | "middle"> = {
      l: "left",
      r: "right",
      m: "middle",
      left: "left",
      right: "right",
      middle: "middle",
    };
    const button = buttons[options.mouseButton ?? "left"];
    if (!button) throw new TypeError("Unknown mouse button");
    const key = options.key ? normalizeKey(options.key) : undefined;
    return this.guard(async (session) => {
      const { page } = session;
      if (key) await page.keyboard.down(key);
      try {
        if (Array.isArray(target))
          await page.mouse.click(target[0], target[1], {
            button,
            clickCount: options.clickCount,
            delay: options.durationMs,
          });
        else {
          const element = await this.element(session, target);
          try {
            await element.click({
              button,
              clickCount: options.clickCount,
              delay: options.durationMs,
              timeout: 10000,
            });
          } finally {
            await element.dispose();
          }
        }
      } finally {
        if (key) await page.keyboard.up(key).catch(() => {});
      }
    });
  }
  async drag(from: Vec2, to: Vec2) {
    return this.guard(async ({ page }) => {
      await page.mouse.move(...from);
      await page.mouse.down();
      try {
        await page.mouse.move(...to, { steps: 20 });
      } finally {
        await page.mouse.up().catch(() => {});
      }
    });
  }
  async scroll(target: number | Vec2, direction: string, pages = 1) {
    const d =
      ({ u: "up", d: "down", l: "left", r: "right" } as Record<string, string>)[
        direction
      ] ?? direction;
    if (
      !["up", "down", "left", "right"].includes(d) ||
      !Number.isFinite(pages) ||
      pages <= 0
    )
      throw new TypeError("Invalid scroll arguments");
    return this.guard(async (session) => {
      let point: Vec2;
      let height = 500;
      if (Array.isArray(target)) point = target;
      else {
        const element = await this.element(session, target);
        try {
          const box = await element.boundingBox();
          if (!box) throw new Error("Element is not visible");
          point = [box.x + box.width / 2, box.y + box.height / 2];
          height = box.height;
        } finally {
          await element.dispose();
        }
      }
      await session.page.mouse.move(...point);
      await session.page.mouse.wheel(
        d === "left" ? -height * pages : d === "right" ? height * pages : 0,
        d === "up" ? -height * pages : d === "down" ? height * pages : 0,
      );
    });
  }
  async setValue(index: number, value: string) {
    return this.guard(async (session) => {
      const element = await this.element(session, index);
      try {
        await element.fill(value, { timeout: 10000 });
      } finally {
        await element.dispose();
      }
    });
  }
  async selectText(
    index: number,
    text: string,
    options: { prefix?: string; suffix?: string; selectionType?: string } = {},
  ) {
    return this.guard(async (session) => {
      const element = await this.element(session, index);
      try {
        await element.evaluate(
          (element, { text, options }) => {
            if (
              !(
                element instanceof HTMLInputElement ||
                element instanceof HTMLTextAreaElement
              )
            )
              throw new Error(
                "Selection currently requires an input or textarea",
              );
            const search =
              (options.prefix ?? "") + text + (options.suffix ?? "");
            const at = element.value.indexOf(search);
            if (at < 0 || element.value.indexOf(search, at + 1) >= 0)
              throw new Error(
                "Text is missing or ambiguous; supply prefix/suffix",
              );
            const start = at + (options.prefix ?? "").length;
            const end = start + text.length;
            element.focus();
            element.setSelectionRange(
              options.selectionType === "cursor_after" ? end : start,
              options.selectionType === "cursor_before" ? start : end,
            );
          },
          { text, options },
        );
      } finally {
        await element.dispose();
      }
    });
  }
  async performSecondaryAction(index: number, action: string) {
    if (action === "AXPress" || action === "press") return this.click(index);
    throw new Error(
      `Browser AX action ${action} is not exposed; use the documented Playwright locator method.`,
    );
  }
  private async focus(session: Connection, index: number | null) {
    if (index === null) return;
    const element = await this.element(session, index);
    try {
      await element.focus();
    } finally {
      await element.dispose();
    }
  }
  async typeText(index: number | null, text: string) {
    return this.guard(async (session) => {
      await this.focus(session, index);
      await session.page.keyboard.insertText(text);
    });
  }
  async pressKey(
    index: number | null,
    key: string,
    options: { durationMs?: number } = {},
  ) {
    return this.guard(async (session) => {
      await this.focus(session, index);
      await session.page.keyboard.press(normalizeKey(key), {
        delay: options.durationMs,
      });
    });
  }
  async paste(
    index: number | null,
    text: string,
    options: { format?: string } = {},
  ) {
    if (options.format && !["text", "html"].includes(options.format))
      throw new Error(
        "Browser markdown paste requires rendering to HTML first",
      );
    return this.guard(async (session) => {
      await this.focus(session, index);
      if (!options.format || options.format === "text")
        return session.page.keyboard.insertText(text);
      await session.page.evaluate((html) => {
        if (!document.execCommand("insertHTML", false, html))
          throw new Error("The active element does not accept rich HTML paste");
      }, text);
    });
  }
  goto(url: string) {
    return this.guard(({ page }) =>
      page.goto(url, { waitUntil: "domcontentloaded" }),
    );
  }
  back() {
    return this.guard(({ page }) =>
      page.goBack({ waitUntil: "domcontentloaded" }),
    );
  }
  forward() {
    return this.guard(({ page }) =>
      page.goForward({ waitUntil: "domcontentloaded" }),
    );
  }
  reload() {
    return this.guard(({ page }) =>
      page.reload({ waitUntil: "domcontentloaded" }),
    );
  }
  close() {
    return this.guard(({ page }) => page.close());
  }
  async markDeliverable() {
    this.permit();
    await this.control("DesktopUse.markTab", {
      tabId: Number(this.id),
      mode: "deliverable",
    });
    this.emit({
      type: "text",
      text: `Deliverable tab: ${(await this.session()).page.url()}`,
    });
  }
  async markHandoff() {
    this.permit();
    await this.control("DesktopUse.markTab", {
      tabId: Number(this.id),
      mode: "handoff",
    });
    this.emit({
      type: "text",
      text: `Handoff tab: ${(await this.session()).page.url()}`,
    });
  }
}
function normalizeKey(key: string): string {
  return key
    .split("+")
    .map(
      (value) =>
        (
          ({
            super: "Meta",
            cmd: "Meta",
            command: "Meta",
            ctrl: "Control",
            alt: "Alt",
            option: "Alt",
            shift: "Shift",
            Return: "Enter",
            return: "Enter",
            Up: "ArrowUp",
            Down: "ArrowDown",
            Left: "ArrowLeft",
            Right: "ArrowRight",
          }) as Record<string, string>
        )[value] ?? value,
    )
    .join("+");
}

export class BrowserAPI {
  private tabs = new Map<string, BrowserTab>();
  constructor(
    private readonly emit: (output: Output) => void,
    private readonly activity?: (input: {
      app?: string;
      name: string;
    }) => Promise<unknown>,
    private readonly allowed?: () => boolean,
  ) {}
  async listBrowsers(options: Options = {}) {
    const items = (await endpoints()).map((entry) => ({
      id: entry.id,
      name: entry.name,
      family: "chromium",
      type: "extension",
      metadata: { extensionInstanceId: entry.id },
    }));
    if (options.emit !== false)
      this.emit({ type: "text", text: JSON.stringify(items) });
    return items;
  }
  private async endpoint(id?: string): Promise<Endpoint> {
    const all = await endpoints();
    const matches = id
      ? all.filter(
          (entry) =>
            entry.id === id ||
            entry.name.toLowerCase() === id.toLowerCase() ||
            (id === "chrome" && entry.name === "Chrome"),
        )
      : all;
    if (matches.length !== 1)
      throw new Error(
        matches.length
          ? "Multiple browser profiles match. Select an exact id from cua.listBrowsers()."
          : "Browser extension is not connected. Install this repository's extension and native host, then click its toolbar icon.",
      );
    return matches[0];
  }
  async listTabs(
    options: { browser?: string; emit?: boolean } = {},
  ): Promise<TabInfo[]> {
    const entries = options.browser
      ? [await this.endpoint(options.browser)]
      : await endpoints();
    const result: TabInfo[] = [];
    for (const entry of entries) {
      const data = await rpc(entry, "DesktopUse.listTabs");
      for (const tab of data.tabs as {
        id: number;
        title?: string;
        url?: string;
      }[])
        result.push({
          id: String(tab.id),
          providerTabId: String(tab.id),
          browserId: entry.id,
          title: tab.title ?? "",
          url: tab.url ?? "",
        });
    }
    if (options.emit !== false)
      this.emit({ type: "text", text: JSON.stringify(result) });
    return result;
  }
  async getBrowser(
    options: { id?: string; extensionInstanceId?: string; url?: string } = {},
  ) {
    let id = options.id ?? options.extensionInstanceId;
    if (options.url) {
      const matches = (await this.listTabs({ emit: false })).filter(
        (tab) => tab.url === options.url,
      );
      if (matches.length !== 1)
        throw new Error("URL must identify exactly one existing tab");
      id = matches[0].browserId;
    }
    const endpoint = await this.endpoint(id);
    this.emit({ type: "text", text: doc });
    return { browserId: endpoint.id, documentation: async () => doc };
  }
  async getTab(
    reference: string | { url?: string; mention?: string },
    options: { browser?: string } = {},
  ) {
    if (typeof reference !== "string" && reference.mention)
      throw new Error(
        "Codex tab mention URLs are host-specific. Use an existing tab ID or exact URL from cua.listTabs().",
      );
    const matches = (
      await this.listTabs({ browser: options.browser, emit: false })
    ).filter((tab) =>
      typeof reference === "string"
        ? tab.id === reference
        : tab.url === reference.url,
    );
    if (matches.length !== 1)
      throw new Error(
        `Expected one existing tab; found ${matches.length}. No tab was opened.`,
      );
    const info = matches[0];
    const endpoint = await this.endpoint(info.browserId);
    await this.activity?.({
      app: endpoint.browserPid ? String(endpoint.browserPid) : undefined,
      name: endpoint.name,
    });
    const key = `${endpoint.id}:${info.id}`;
    let tab = this.tabs.get(key);
    if (!tab) {
      // The browser's helper restarts on a new port with a new token; resolve it by the stable
      // browser ID for every connection and request instead of keeping the first endpoint.
      tab = new BrowserTab(
        info,
        () => this.connect(info),
        this.emit,
        async (method, params) =>
          rpc(await this.endpoint(info.browserId), method, params, info.id),
        this.allowed,
      );
      this.tabs.set(key, tab);
    }
    this.emit({ type: "text", text: doc });
    await tab.getAXState({ disableDiffing: true });
    return tab;
  }
  private async connect(info: TabInfo): Promise<Connection> {
    const endpoint = await this.endpoint(info.browserId);
    const browser = await chromium.connectOverCDP(
      `ws://127.0.0.1:${endpoint.port}/cdp?tabId=${info.id}`,
      {
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "x-desktop-use-task": taskId,
        },
        noDefaults: true,
        timeout: 15000,
      },
    );
    const context = browser.contexts()[0];
    const page =
      context.pages()[0] ??
      (await context.waitForEvent("page", { timeout: 10000 }));
    const cdp = {
      send: (method: string, params: Record<string, unknown> = {}) =>
        rpc(
          endpoint,
          "DesktopUse.command",
          { tabId: Number(info.id), method, params },
          info.id,
        ),
    } as Pick<CDPSession, "send">;
    return { browser, page, cdp };
  }
  async createBrowserTab(
    id: string,
    url = "about:blank",
    options: { visible?: boolean; sessionName?: string } = {},
  ) {
    const endpoint = await this.endpoint(id);
    const result = await rpc(endpoint, "DesktopUse.openTab", {
      url,
      ...options,
    });
    const tab = result.tab as { id: number };
    return this.getTab(String(tab.id), { browser: endpoint.id });
  }
}
