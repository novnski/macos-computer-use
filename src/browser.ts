import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Browser,
  type CDPSession,
  chromium,
  type ElementHandle,
  type Locator,
  type Page,
} from "playwright-core";
import WebSocket from "ws";
import { TabCdpClient } from "./browser-cdp.js";
import { type RawClient, TabDevTools } from "./browser-dev.js";
import {
  assertSensitiveAllowed,
  sensitiveSiteList,
  sensitiveSiteRule,
} from "./browser-guard.js";
import {
  closeIsolatedBrowsers,
  launchIsolatedBrowser,
} from "./browser-isolated.js";
import { maskedScreenshotOptions, passwordMask } from "./browser-privacy.js";
import { type RecordedAction, TabRecording } from "./browser-recording.js";
import { rankElements, TabRefs } from "./browser-snapshot.js";
import { capabilities, TabSurfaces } from "./browser-surfaces.js";
import { BrowserTransfers } from "./browser-transfers.js";
import type { Output } from "./cua.js";

type Endpoint = {
  id: string;
  pid: number;
  browserPid?: number;
  port: number;
  token: string;
  name: string;
  protocolVersion?: number;
  /** An isolated managed profile owned by one task (src/browser-isolated.ts). */
  isolated?: { profile: string; taskId: string };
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
const directory = join(homedir(), "Library/Caches/macos-computer-use/browsers");
export const taskId = process.env.MACOS_COMPUTER_USE_TASK_ID ?? randomUUID();
export async function endBrowserTask() {
  await Promise.allSettled(
    (await endpoints()).map((endpoint) =>
      rpc(endpoint, "MacOSComputerUse.endTask"),
    ),
  );
  // Isolated profiles live for one turn: close this task's browsers and delete their profiles.
  await closeIsolatedBrowsers(taskId).catch(() => 0);
}
const doc =
  "Browser tabs expose getAXState, getScreenshot, getAXStateAndScreenshot, click, drag, scroll, selectText, setValue, performSecondaryAction, paste, pressKey, typeText, goto, back, forward, reload, close, markDeliverable, and markHandoff. Numeric targets come from the latest AX tree. Coordinates are viewport CSS pixels. tab.playwright provides Playwright Page methods and locators, including getByRole/getByText/getByLabel/locator/evaluate; tab.playwright.domSnapshot() returns an ARIA snapshot. Tabs also expose clipboard.read/readText/write/writeText, dom_cua.get_visible_dom/click/double_click/scroll/type/keypress/downloadMedia, cua coordinate controls, getJsDialog(), dev.logs(), capabilities.list/get(), title(), url(), screenshot(), and content exports. tab.snapshot() lists interactive elements with refs (@e1) that tab actions accept and diffs later calls; tab.find('search box') returns ranked refs. tab.dev.trace/network and tab.recording measure and record. Tool approvals belong to the MCP host; explicitly user-blocked sites are refused (site_blocked_by_user). cua.getBrowser({isolated:true}) opens a logged-out profile deleted at turn end. Browser objects expose tabs.list/get/new/selected, user.openTabs/claimTab, history, nameSession, and capabilities. Browser actions target the selected tab without activating it unless requested. Read state after actions; never blindly replay uncertain inputs.";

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
        value.isolated &&
        (typeof value.isolated.profile !== "string" ||
          typeof value.isolated.taskId !== "string")
      )
        continue;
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
/** Registered browsers this task may use: the user's, plus isolated ones it owns. */
async function visibleEndpoints() {
  return (await endpoints()).filter(
    (entry) => !entry.isolated || entry.isolated.taskId === taskId,
  );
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
          "x-macos-computer-use-task": taskId,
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

type Callback = (...args: unknown[]) => unknown;
const serviceOriginals = new WeakMap<object, object>();
/** Used only inside the service to snapshot synchronous, read-only event metadata. */
export function originalPlaywrightObject(value: object) {
  return serviceOriginals.get(value) ?? value;
}
/** The JS cell lifecycle: whether the calling code's cell still runs, and error routing for
 * callbacks it registers. Absent outside the cell runtime (tests, direct API use). */
export type CellScope = {
  current: () => boolean;
  callback: (callback: Callback) => Callback;
};
// Playwright calls these methods' function arguments in Node with its own objects; function
// arguments of every other method may be serialized into the page and must stay untouched.
const callbackMethods = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
  "off",
  "removeListener",
  "route",
  "unroute",
  "routeWebSocket",
  "waitForEvent",
  "waitForRequest",
  "waitForResponse",
  "exposeBinding",
  "addLocatorHandler",
]);
const dataTypes = [
  ArrayBuffer,
  Date,
  RegExp,
  Error,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Promise,
  URL,
];
const isContainer = (value: object) =>
  Array.isArray(value) ||
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * Hands cells Playwright objects whose every call is checked when it runs, not when the object
 * was obtained: a saved locator, method, keyboard, frame or handle cannot act once its cell
 * returned, while a later running cell may keep using it. Event handlers belong to the cell that
 * registered them and receive guarded objects too.
 */
function playwrightGuard(
  permit: () => void,
  scope?: CellScope,
  extra?: (owner: object, key: PropertyKey) => unknown,
  intercept?: (
    key: PropertyKey,
    action: () => unknown,
    args: unknown[],
    owner: object,
  ) => unknown,
) {
  const proxies = new WeakMap<object, object>();
  const originals = new WeakMap<object, object>();
  const handlers = new WeakMap<
    Callback,
    {
      wrapped: Callback;
      context: ReturnType<typeof AsyncLocalStorage.snapshot>;
    }
  >();
  const map = (
    value: object,
    depth: number,
    each: (item: unknown, depth: number) => unknown,
  ) => {
    let changed = false;
    const convert = (item: unknown) => {
      const result = each(item, depth + 1);
      changed ||= result !== item;
      return result;
    };
    const copy = Array.isArray(value)
      ? value.map(convert)
      : Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, convert(item)]),
        );
    return changed ? copy : value;
  };
  const wrap = (value: unknown, depth = 0): unknown => {
    if (typeof value !== "object" || value === null || originals.has(value))
      return value;
    if (isContainer(value)) return depth > 1 ? value : map(value, depth, wrap);
    if (
      ArrayBuffer.isView(value) ||
      dataTypes.some((type) => value instanceof type)
    )
      return value;
    let proxy = proxies.get(value);
    if (!proxy) {
      proxy = new Proxy(value, {
        get: (target, key) => {
          const member =
            extra?.(target, key) ?? Reflect.get(target, key, target);
          return typeof member === "function"
            ? method(member as Callback, target, key)
            : wrap(member);
        },
      });
      proxies.set(value, proxy);
      originals.set(proxy, value);
      serviceOriginals.set(proxy, value);
    }
    return proxy;
  };
  const handler = (callback: Callback) => {
    let entry = handlers.get(callback);
    if (!entry) {
      const guarded = scope?.callback(callback) ?? callback;
      const state = {
        context: AsyncLocalStorage.snapshot(),
        wrapped(this: unknown, ...args: unknown[]) {
          return state.context(() =>
            guarded.apply(
              this,
              args.map((arg) => wrap(arg)),
            ),
          );
        },
      };
      entry = state;
      handlers.set(callback, entry);
    } else entry.context = AsyncLocalStorage.snapshot();
    return entry.wrapped;
  };
  const unwrap = (value: unknown, callbacks: boolean, depth = 0): unknown => {
    if (typeof value === "function")
      return callbacks ? handler(value as Callback) : value;
    if (typeof value !== "object" || value === null) return value;
    const original = originals.get(value);
    if (original) return original;
    return isContainer(value) && depth < 4
      ? map(value, depth, (item, next) => unwrap(item, callbacks, next))
      : value;
  };
  const method = (member: Callback, owner: object, key: PropertyKey) =>
    function (this: unknown, ...args: unknown[]) {
      try {
        permit();
      } catch (error) {
        if (member.constructor.name === "AsyncFunction")
          return Promise.reject(error);
        throw error;
      }
      const callbacks = typeof key === "string" && callbackMethods.has(key);
      const invoke = () =>
        member.apply(
          owner,
          args.map((arg) => {
            const value = unwrap(arg, callbacks);
            if (
              key !== "evaluate" &&
              key !== "evaluateAll" &&
              value &&
              typeof value === "object" &&
              "timeoutMs" in value
            ) {
              const { timeoutMs, ...rest } = value as Record<string, unknown>;
              return { ...rest, timeout: timeoutMs };
            }
            return value;
          }),
        );
      const result = intercept ? intercept(key, invoke, args, owner) : invoke();
      return result instanceof Promise
        ? result.then((value) => wrap(value))
        : wrap(result);
    };
  return { wrap, method };
}

class BrowserTab {
  readonly id: string;
  readonly playwright: Page & { domSnapshot(): Promise<string> };
  private nodes = new Map<number, number>();
  private previous?: string;
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private readonly surfaces: TabSurfaces;
  private readonly transfers: BrowserTransfers;
  private readonly refs: TabRefs;
  private readonly devtools: TabDevTools;
  private readonly recorder: TabRecording;
  private rawClient?: Promise<TabCdpClient>;
  private rawUsers = 0;
  readonly clipboard: TabSurfaces["clipboard"];
  readonly dev: TabSurfaces["dev"] & TabDevTools["api"];
  readonly recording: TabRecording["api"];
  readonly cua: TabSurfaces["cua"];
  readonly dom_cua: TabSurfaces["dom_cua"];
  readonly capabilities: TabSurfaces["capabilities"];
  readonly content: TabSurfaces["content"];
  constructor(
    info: TabInfo,
    private readonly connect: () => Promise<Connection>,
    private readonly emit: (output: Output) => void,
    private readonly control: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>,
    private readonly transferEndpoint: () => Promise<Endpoint>,
    private readonly scope?: CellScope,
  ) {
    this.id = info.id;
    this.transfers = new BrowserTransfers(
      transferEndpoint,
      info.id,
      taskId,
      () => this.permit(),
      () => {
        if (!this.connection) throw new Error("Tab is disconnected");
        return this.connection.page;
      },
    );
    this.surfaces = new TabSurfaces(
      (run) => this.guard(run),
      control,
      (path) => this.emit({ type: "text", text: `Saved media: ${path}` }),
    );
    this.clipboard = this.surfaces.clipboard;
    this.refs = new TabRefs(info.id);
    const raw: RawClient = {
      acquire: () => this.acquireRaw(),
      release: () => this.releaseRaw(),
    };
    // Traces and recordings use their own extension client: no Playwright page (refused while
    // paused, which would hide an interruption) and no dialog race; only the cell check applies.
    const light = async <T>(action: () => Promise<T>) => {
      this.permit();
      return action();
    };
    this.devtools = new TabDevTools(raw, light, info.id);
    this.recorder = new TabRecording(raw, light, info.id);
    this.dev = { ...this.surfaces.dev, ...this.devtools.api };
    this.recording = this.recorder.api;
    this.cua = this.guardSurface(this.surfaces.cua, {
      click: "click",
      double_click: "double click",
      move: "pointer move",
      drag: "drag",
      keypress: "key press",
      type: "typing",
    });
    this.dom_cua = this.guardSurface(this.surfaces.dom_cua, {
      click: "click",
      double_click: "double click",
      keypress: "key press",
      type: "typing",
    });
    this.capabilities = this.guardCapabilities(this.surfaces.capabilities);
    this.content = this.surfaces.content;
    const guard = playwrightGuard(
      () => this.permit(),
      scope,
      (owner, key) =>
        key === "downloadMedia" &&
        typeof Reflect.get(owner, "elementHandle") === "function"
          ? (options?: { timeoutMs?: number }) =>
              this.surfaces.downloadLocator(owner as Locator, options)
          : undefined,
      (key, action, args, owner) => {
        const page = this.connection?.page;
        if (page && key === "screenshot")
          return maskedScreenshotOptions(owner, page, args[0]).then(
            (options) => {
              args[0] = options;
              return action();
            },
          );
        // The explicit download wait owns completion because the captured response cannot
        // commit a navigation, including when a server leaves its response unfinished.
        if (
          page &&
          this.transfers.pending() &&
          ["click", "dblclick", "tap", "press"].includes(String(key)) &&
          owner !== page.mouse &&
          owner !== page.keyboard &&
          owner !== page.touchscreen
        ) {
          const optionIndex =
            typeof args[0] === "string"
              ? key === "press" && typeof args[1] === "string"
                ? 2
                : 1
              : 0;
          args[optionIndex] = {
            ...(args[optionIndex] as Record<string, unknown> | undefined),
            noWaitAfter: true,
          };
        }
        const actions = new Set([
          "click",
          "dblclick",
          "press",
          "pressSequentially",
          "type",
          "fill",
          "check",
          "uncheck",
          "selectOption",
          "setChecked",
          "goto",
          "reload",
          "goBack",
          "goForward",
          "evaluate",
          "evaluateHandle",
          "evaluateAll",
          "dispatchEvent",
          "tap",
          "hover",
          "focus",
          "insertText",
          "down",
          "up",
          "move",
          "wheel",
          "setInputFiles",
          "setFiles",
        ]);
        if (!page || typeof key !== "string" || !actions.has(key))
          return action();
        const navigation = ["goto", "reload", "goBack", "goForward"].includes(
          key,
        );
        return this.transfers
          .ready()
          .then(async () => {
            if (!navigation) await this.allowPlaywright(page, key, args, owner);
          })
          .then(() => this.dialogAware(page, action));
      },
    );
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
        const page = connection.page;
        if (key === "waitForEvent")
          return guard.method(
            (event, options) =>
              event === "download"
                ? this.transfers.wait(
                    (options ?? {}) as { timeout?: number; timeoutMs?: number },
                  )
                : page.waitForEvent(
                    event as "filechooser",
                    options as { timeout?: number },
                  ),
            page,
            key,
          );
        if (
          [
            "on",
            "once",
            "addListener",
            "prependListener",
            "prependOnceListener",
          ].includes(String(key))
        )
          return guard.method(
            (event, listener) => {
              if (event === "download")
                throw new Error(
                  "Use an awaited tab.playwright.waitForEvent('download') before the triggering action; persistent download listeners are not supported",
                );
              return (Reflect.get(page, key, page) as Callback).call(
                page,
                event,
                listener,
              );
            },
            page,
            key,
          );
        if (key === "domSnapshot")
          return guard.method(
            async () =>
              (
                await Promise.all(
                  page
                    .frames()
                    .map(
                      async (frame) =>
                        `${frame === page.mainFrame() ? "" : `Frame ${frame.url()}:\n`}${await frame.locator("body").ariaSnapshot()}`,
                    ),
                )
              ).join("\n"),
            page,
            key,
          );
        if (key === "elementInfo")
          return guard.method(
            (options) =>
              this.surfaces.elementInfo(
                options as Parameters<TabSurfaces["elementInfo"]>[0],
              ),
            page,
            key,
          );
        if (key === "elementScreenshot")
          return guard.method(
            (options) =>
              this.surfaces.elementScreenshot(
                options as Parameters<TabSurfaces["elementScreenshot"]>[0],
              ),
            page,
            key,
          );
        if (key === "expectNavigation")
          return guard.method(
            async (action, input) => {
              const options = (input ?? {}) as {
                timeoutMs?: number;
                timeout?: number;
                url?: string;
                waitUntil?: "load" | "domcontentloaded" | "networkidle";
              };
              const wait = options.url
                ? page.waitForURL(options.url, {
                    timeout: options.timeout ?? options.timeoutMs,
                    waitUntil: options.waitUntil,
                  })
                : page.waitForNavigation({
                    timeout: options.timeout ?? options.timeoutMs,
                    waitUntil: options.waitUntil,
                  });
              try {
                const [result] = await Promise.all([
                  (action as () => Promise<unknown>)(),
                  wait,
                ]);
                return result;
              } catch (error) {
                void wait.catch(() => {});
                throw error;
              }
            },
            page,
            key,
          );
        if (key === "waitForLoadState")
          return guard.method(
            (state, options) => {
              if (typeof state === "object" && state) {
                const opts = state as {
                  state?: "load" | "domcontentloaded" | "networkidle";
                  timeout?: number;
                  timeoutMs?: number;
                };
                return page.waitForLoadState(opts.state, {
                  timeout: opts.timeout ?? opts.timeoutMs,
                });
              }
              return page.waitForLoadState(
                state as
                  | "load"
                  | "domcontentloaded"
                  | "networkidle"
                  | undefined,
                options as { timeout?: number },
              );
            },
            page,
            key,
          );
        const value = Reflect.get(page, key, page);
        return typeof value === "function"
          ? guard.method(value as Callback, page, key)
          : guard.wrap(value);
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
      this.surfaces.bind(this.connection.page);
      this.connection.page.on("close", () => this.transfers.interrupt());
      this.connection.browser.on("disconnected", () =>
        this.transfers.interrupt(),
      );
    } catch (error) {
      throw new Error(
        `Browser tab is not reachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return this.connection;
  }
  private async dialogAware<T>(
    page: Page,
    action: () => T | Promise<T>,
  ): Promise<T> {
    let opened: () => void = () => {};
    const dialog = new Promise<never>((_resolve, reject) => {
      opened = () =>
        reject(
          new Error(
            "dialog_pending: the action opened a JavaScript dialog. Call tab.getJsDialog() and resolve it; do not replay the input.",
          ),
        );
      page.once("dialog", opened);
    });
    try {
      return await Promise.race([Promise.resolve().then(action), dialog]);
    } finally {
      page.off("dialog", opened);
    }
  }
  private permit() {
    if (this.scope && !this.scope.current()) throw new Error(backgroundRefusal);
  }
  private async guard<T>(run: (session: Connection) => Promise<T>): Promise<T> {
    this.permit();
    const session = await this.session();
    // Reconnecting waits; the cell may have returned (or failed) meanwhile.
    this.permit();
    await this.transfers.ready();
    try {
      return await this.dialogAware(session.page, () => run(session));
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
              "[data-macos-computer-use-cursor]",
            );
            if (cursor) cursor.style.visibility = hidden ? "hidden" : "";
          }, hidden)
          .catch(() => {});
      await toggle(true);
      let data: Buffer;
      try {
        data = await page.screenshot({ type: "png", ...passwordMask(page) });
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
  private send(session: Connection) {
    return (method: string, params: Record<string, unknown> = {}) =>
      session.cdp.send(method as never, params as never) as Promise<
        Record<string, unknown>
      >;
  }
  private async element(
    session: Connection,
    target: number | string,
  ): Promise<ElementHandle<HTMLElement>> {
    const { page, cdp } = session;
    const backendNodeId =
      typeof target === "string"
        ? await this.refs.resolve(this.send(session), target)
        : this.nodes.get(target);
    if (!backendNodeId)
      throw new Error(
        "Unknown or non-DOM AX index; call getAXState and select a fresh target.",
      );
    const { object } = await cdp.send("DOM.resolveNode", {
      backendNodeId,
    });
    if (!object.objectId)
      throw new Error("AX element no longer resolves; observe again.");
    const key = `__macos_computer_use_${randomUUID().replaceAll("-", "")}`;
    await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function(key){globalThis[key]=this;}",
      arguments: [{ value: key }],
      returnByValue: true,
    });
    try {
      // The node lives in its own frame's realm (refs can name same-process iframe content):
      // only that frame sees the key. The main frame is tried first.
      const main = page.mainFrame();
      for (const frame of [main, ...page.frames().filter((f) => f !== main)]) {
        const handle = await frame
          .evaluateHandle((key) => {
            const root = globalThis as unknown as Record<string, unknown>;
            const value = root[key];
            delete root[key];
            return value;
          }, key)
          .catch(() => undefined);
        const element = handle?.asElement();
        if (element) return element as ElementHandle<HTMLElement>;
        await handle?.dispose();
      }
      throw new Error("AX node is not an element");
    } finally {
      await cdp.send("Runtime.releaseObject", {
        objectId: object.objectId,
      });
    }
  }
  /**
   * Sensitive-site check right before dispatch: the page, plus the target's own frame when the
   * page embeds a sensitive frame (a payment iframe inside an ordinary shop).
   */
  private async allow(
    session: Connection,
    action: string,
    target: { element?: ElementHandle; point?: Vec2; focused?: boolean } = {},
  ) {
    const { page } = session;
    const urls: (string | undefined)[] = [page.url()];
    const sensitiveFrame = page
      .frames()
      .find(
        (frame) => frame !== page.mainFrame() && sensitiveSiteRule(frame.url()),
      );
    if (sensitiveFrame) {
      if (target.element) urls.push((await target.element.ownerFrame())?.url());
      else if (target.point) urls.push(await frameUrlAt(page, target.point));
      else if (target.focused) urls.push(await focusedFrameUrl(page));
      // The target frame cannot be resolved: treat the action as aimed at that frame.
      else urls.push(sensitiveFrame.url());
    }
    await assertSensitiveAllowed(urls, action, taskId);
  }
  private async allowPlaywright(
    page: Page,
    key: string,
    args: unknown[],
    owner: object,
  ) {
    const isFrame =
      owner !== page && typeof Reflect.get(owner, "childFrames") === "function";
    const locator =
      !isFrame &&
      owner !== page &&
      typeof Reflect.get(owner, "elementHandle") === "function" &&
      typeof Reflect.get(owner, "boundingBox") === "function"
        ? (owner as Locator)
        : undefined;
    const pointer =
      owner === page.mouse && typeof args[0] === "number"
        ? ([Number(args[0]), Number(args[1])] as Vec2)
        : undefined;
    const keyboard = owner === page.keyboard;
    const urls: (string | undefined)[] = [page.url()];
    if (isFrame) urls.push((owner as { url(): string }).url());
    const sensitiveFrame = page
      .frames()
      .find(
        (frame) => frame !== page.mainFrame() && sensitiveSiteRule(frame.url()),
      );
    if (sensitiveFrame && !isFrame) {
      if (locator) {
        const handle = await locator
          .elementHandle({ timeout: 2000 })
          .catch(() => null);
        urls.push(
          handle ? (await handle.ownerFrame())?.url() : sensitiveFrame.url(),
        );
        await handle?.dispose();
      } else if (pointer) urls.push(await frameUrlAt(page, pointer));
      else if (keyboard) urls.push(await focusedFrameUrl(page));
      else urls.push(sensitiveFrame.url());
    }
    await assertSensitiveAllowed(urls, `Playwright ${key}`, taskId);
    if (!this.recorder.active || !recordedPlaywright.has(key)) return;
    let point = pointer;
    if (!point && locator) {
      const box = await locator
        .boundingBox({ timeout: 1000 })
        .catch(() => null);
      if (box) point = [box.x + box.width / 2, box.y + box.height / 2];
    }
    const typed = ["fill", "type", "pressSequentially", "insertText"].includes(
      key,
    );
    let secure = false;
    if (typed)
      secure = locator
        ? await locator
            .evaluate(
              (element) =>
                element instanceof HTMLInputElement &&
                element.type === "password",
              undefined,
              { timeout: 1000 },
            )
            .catch(() => false)
        : await focusedSecure(page);
    const target = locator ? describeLocator(String(locator)) : "";
    // Locator and keyboard methods take the text first; page/frame selector methods second.
    const argument = args[locator || keyboard ? 0 : 1];
    const value = typeof argument === "string" ? argument : "";
    this.recorder.record({
      kind: typed
        ? "type"
        : key === "press"
          ? "key"
          : key === "wheel"
            ? "scroll"
            : "click",
      label: typed
        ? `type ${secure ? "***" : JSON.stringify(clipLabel(value))}`
        : key === "press"
          ? `press ${value}`
          : `${key === "dblclick" ? "double click" : key} ${target}`.trim(),
      ...(point ? { x: point[0], y: point[1] } : {}),
    });
  }
  /** Overlay for a tab-level action while a recording runs (no work otherwise). */
  private async recordTab(
    action: RecordedAction,
    element?: ElementHandle,
    ref?: number | string,
  ) {
    if (!this.recorder.active) return;
    let { x, y } = action;
    if (element && x === undefined) {
      const box = await element.boundingBox().catch(() => null);
      if (box) {
        x = box.x + box.width / 2;
        y = box.y + box.height / 2;
      }
    }
    const name = typeof ref === "string" ? this.refs.describe(ref) : "";
    this.recorder.record({
      ...action,
      label:
        name && action.kind === "click"
          ? `${action.label} ${name}`
          : action.label,
      ...(x !== undefined ? { x, y } : {}),
    });
  }
  private async isSecure(session: Connection, element?: ElementHandle) {
    if (!this.recorder.active) return false;
    return element
      ? element
          .evaluate(
            (node) =>
              node instanceof HTMLInputElement && node.type === "password",
          )
          .catch(() => false)
      : focusedSecure(session.page);
  }
  private async acquireRaw() {
    this.rawUsers++;
    try {
      let client = await this.rawClient?.catch(() => undefined);
      if (!client || client.closed) {
        this.rawClient = this.transferEndpoint().then((endpoint) =>
          TabCdpClient.open(endpoint, this.id, taskId),
        );
        client = await this.rawClient;
      }
      return client;
    } catch (error) {
      this.rawUsers--;
      this.rawClient = undefined;
      throw error;
    }
  }
  private async releaseRaw() {
    this.rawUsers = Math.max(0, this.rawUsers - 1);
    if (this.rawUsers || !this.rawClient) return;
    const client = await this.rawClient.catch(() => undefined);
    if (this.rawUsers) return;
    this.rawClient = undefined;
    await client?.close();
  }
  /** Coordinate and DOM-node surfaces: input methods pass the sensitive-site check first. */
  private guardSurface<T extends object>(
    surface: T,
    inputs: Record<string, string>,
  ): T {
    const keyboard = new Set(["keypress", "type"]);
    return Object.fromEntries(
      Object.entries(surface).map(([key, value]) => {
        const action = inputs[key];
        if (!action || typeof value !== "function") return [key, value];
        return [
          key,
          async (...args: unknown[]) => {
            const options = (args[0] ?? {}) as {
              x?: number;
              y?: number;
              path?: { x: number; y: number }[];
              text?: string;
              keys?: string[];
            };
            const point =
              typeof options.x === "number" && typeof options.y === "number"
                ? ([options.x, options.y] as Vec2)
                : options.path?.[0]
                  ? ([options.path[0].x, options.path[0].y] as Vec2)
                  : undefined;
            await this.guard(async (session) => {
              await this.allow(
                session,
                action,
                point ? { point } : keyboard.has(key) ? { focused: true } : {},
              );
              const end = options.path?.at(-1);
              await this.recordTab({
                kind:
                  key === "drag"
                    ? "drag"
                    : key === "type"
                      ? "type"
                      : key === "keypress"
                        ? "key"
                        : "click",
                label:
                  key === "type"
                    ? `type ${(await this.isSecure(session)) ? "***" : JSON.stringify(clipLabel(options.text ?? ""))}`
                    : key === "keypress"
                      ? `press ${(options.keys ?? []).join("+")}`
                      : action,
                ...(point ? { x: point[0], y: point[1] } : {}),
                ...(key === "drag" && end
                  ? { to: [end.x, end.y] as Vec2 }
                  : {}),
              });
            });
            return (value as (...a: unknown[]) => unknown).apply(surface, args);
          },
        ];
      }),
    ) as T;
  }
  /** Explicitly blocked sites permit reads; mutating raw CDP commands are refused. */
  private guardCapabilities(
    caps: TabSurfaces["capabilities"],
  ): TabSurfaces["capabilities"] {
    return {
      list: () => caps.list(),
      get: async (id: string) => {
        const api = await caps.get(id);
        if (id !== "cdp") return api;
        const cdp = api as Record<string, unknown> & {
          send: (...args: unknown[]) => Promise<unknown>;
        };
        return {
          ...cdp,
          send: async (method: string, ...rest: unknown[]) => {
            if (!readOnlyCdp.test(String(method)))
              await this.guard((session) =>
                this.allow(session, `CDP ${method}`),
              );
            return cdp.send(method, ...rest);
          },
        };
      },
    };
  }
  async click(
    target: number | Vec2 | string,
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
    const label =
      (options.clickCount ?? 1) > 1
        ? "double click"
        : button === "left"
          ? "click"
          : `${button} click`;
    return this.guard(async (session) => {
      const { page } = session;
      if (Array.isArray(target)) {
        await this.allow(session, label, { point: target });
        await this.recordTab({
          kind: "click",
          label,
          x: target[0],
          y: target[1],
        });
      }
      const element = Array.isArray(target)
        ? undefined
        : await this.element(session, target);
      try {
        if (element) {
          await this.allow(session, label, { element });
          await this.recordTab(
            { kind: "click", label },
            element,
            target as string,
          );
        }
        if (key) await page.keyboard.down(key);
        try {
          if (Array.isArray(target))
            await page.mouse.click(target[0], target[1], {
              button,
              clickCount: options.clickCount,
              delay: options.durationMs,
            });
          else
            await element?.click({
              noWaitAfter: this.transfers.pending(),
              button,
              clickCount: options.clickCount,
              delay: options.durationMs,
              timeout: 10000,
            });
        } finally {
          if (key) await page.keyboard.up(key).catch(() => {});
        }
      } finally {
        await element?.dispose();
      }
    });
  }
  /** Center of an element (ref or AX index) or the point itself, in viewport CSS pixels. */
  private async point(session: Connection, target: number | string | Vec2) {
    if (Array.isArray(target)) return target;
    const element = await this.element(session, target);
    try {
      const box = await element.boundingBox();
      if (!box) throw new Error("Element is not visible");
      return [box.x + box.width / 2, box.y + box.height / 2] as Vec2;
    } finally {
      await element.dispose();
    }
  }
  async drag(from: Vec2 | number | string, to: Vec2 | number | string) {
    return this.guard(async (session) => {
      const { page } = session;
      const start = await this.point(session, from);
      const end = await this.point(session, to);
      await this.allow(session, "drag", { point: start });
      await this.recordTab({
        kind: "drag",
        label: "drag",
        x: start[0],
        y: start[1],
        to: end,
      });
      await page.mouse.move(...start);
      await page.mouse.down();
      try {
        await page.mouse.move(...end, { steps: 20 });
      } finally {
        await page.mouse.up().catch(() => {});
      }
    });
  }
  async scroll(target: number | Vec2 | string, direction: string, pages = 1) {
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
      // Scrolling is reading: it stays allowed on sensitive sites.
      await this.recordTab({
        kind: "scroll",
        label: `scroll ${d}`,
        x: point[0],
        y: point[1],
      });
      await session.page.mouse.move(...point);
      await session.page.mouse.wheel(
        d === "left" ? -height * pages : d === "right" ? height * pages : 0,
        d === "up" ? -height * pages : d === "down" ? height * pages : 0,
      );
    });
  }
  async setValue(index: number | string, value: string) {
    return this.guard(async (session) => {
      const element = await this.element(session, index);
      try {
        await this.allow(session, "set value", { element });
        await this.recordTab(
          {
            kind: "type",
            label: `type ${(await this.isSecure(session, element)) ? "***" : JSON.stringify(clipLabel(value))}`,
          },
          element,
        );
        await element.fill(value, { timeout: 10000 });
      } finally {
        await element.dispose();
      }
    });
  }
  async selectText(
    index: number | string,
    text: string,
    options: { prefix?: string; suffix?: string; selectionType?: string } = {},
  ) {
    return this.guard(async (session) => {
      const element = await this.element(session, index);
      try {
        await this.allow(session, "select text", { element });
        await this.recordTab({ kind: "action", label: "select text" }, element);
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
  async performSecondaryAction(index: number | string, action: string) {
    if (action === "AXPress" || action === "press") return this.click(index);
    throw new Error(
      `Browser AX action ${action} is not exposed; use the documented Playwright locator method.`,
    );
  }
  /** Focuses the target (if any) after the sensitive check; returns whether it is secure. */
  private async focus(
    session: Connection,
    index: number | string | null,
    action: string,
  ) {
    if (index === null) {
      await this.allow(session, action, { focused: true });
      return this.isSecure(session);
    }
    const element = await this.element(session, index);
    try {
      await this.allow(session, action, { element });
      const secure = await this.isSecure(session, element);
      await element.focus();
      return secure;
    } finally {
      await element.dispose();
    }
  }
  async typeText(index: number | string | null, text: string) {
    return this.guard(async (session) => {
      const secure = await this.focus(session, index, "typing");
      await this.recordTab({
        kind: "type",
        label: `type ${secure ? "***" : JSON.stringify(clipLabel(text))}`,
      });
      await session.page.keyboard.insertText(text);
    });
  }
  async pressKey(
    index: number | string | null,
    key: string,
    options: { durationMs?: number } = {},
  ) {
    return this.guard(async (session) => {
      await this.focus(session, index, "key press");
      await this.recordTab({ kind: "key", label: `press ${key}` });
      await session.page.keyboard.press(normalizeKey(key), {
        delay: options.durationMs,
      });
    });
  }
  async paste(
    index: number | string | null,
    text: string,
    options: { format?: string } = {},
  ) {
    if (options.format && !["text", "html"].includes(options.format))
      throw new Error(
        "Browser markdown paste requires rendering to HTML first",
      );
    return this.guard(async (session) => {
      await this.focus(session, index, "paste");
      await this.recordTab({ kind: "type", label: "paste" });
      if (!options.format || options.format === "text")
        return session.page.keyboard.insertText(text);
      await session.page.evaluate((html) => {
        if (!document.execCommand("insertHTML", false, html))
          throw new Error("The active element does not accept rich HTML paste");
      }, text);
    });
  }
  /**
   * Compact interactive snapshot with refs (@e1). Later calls in the same document return a diff
   * unless `diff: false`; output beyond `maxBytes` (default 6000) is saved to a file.
   */
  async snapshot(
    options: {
      diff?: boolean;
      maxBytes?: number;
      headings?: boolean;
      emit?: boolean;
    } = {},
  ): Promise<string> {
    return this.guard(async (session) => {
      const result = await this.refs.snapshot(
        this.send(session),
        { title: await session.page.title() },
        options,
      );
      if (options.emit !== false)
        this.emit({ type: "text", text: result.text });
      return result.text;
    });
  }
  /** Ranks interactive elements for a description (no model call); up to 20 refs with reasons. */
  async find(query: string, options: { limit?: number; emit?: boolean } = {}) {
    return this.guard(async (session) => {
      const read = await this.refs.read(this.send(session));
      const result = rankElements(read.elements, query, options.limit ?? 20);
      if (options.emit !== false)
        this.emit({
          type: "text",
          text: result.matches.length
            ? result.matches
                .map(
                  (match) =>
                    `@${match.ref} ${match.role} ${JSON.stringify(match.name)} (${match.score}: ${match.reasons.join("; ")})`,
                )
                .join("\n")
            : (result.hint ?? "No match."),
        });
      return result;
    });
  }
  /** Whether the current page is on the sensitive-site list, and which rule matched. */
  async sensitiveSite() {
    return this.guard(async ({ page }) => {
      const rule = sensitiveSiteRule(page.url());
      const list = sensitiveSiteList();
      return {
        url: page.url(),
        sensitive: Boolean(rule),
        ...(rule ? { rule: rule.entry, source: rule.source } : {}),
        file: list.file,
        warnings: list.warnings,
      };
    });
  }
  getJsDialog() {
    return this.surfaces.getJsDialog();
  }
  title() {
    return this.guard(({ page }) => page.title());
  }
  url() {
    return this.guard(async ({ page }) => page.url());
  }
  screenshot(
    options: {
      fullPage?: boolean;
      clip?: { x: number; y: number; width: number; height: number };
    } = {},
  ) {
    if (!options.fullPage && !options.clip)
      return this.getScreenshot({ emit: false });
    return this.guard(
      async ({ page }) =>
        new Uint8Array(
          await page.screenshot({
            type: "png",
            ...options,
            ...passwordMask(page),
          }),
        ),
    );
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
    await this.control("MacOSComputerUse.markTab", {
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
    await this.control("MacOSComputerUse.markTab", {
      tabId: Number(this.id),
      mode: "handoff",
    });
    this.emit({
      type: "text",
      text: `Handoff tab: ${(await this.session()).page.url()}`,
    });
  }
}
/** Playwright methods that get an overlay in a running tab recording. */
const recordedPlaywright = new Set([
  "click",
  "dblclick",
  "tap",
  "fill",
  "type",
  "press",
  "pressSequentially",
  "insertText",
  "check",
  "uncheck",
  "setChecked",
  "selectOption",
  "setInputFiles",
  "wheel",
]);
/** CDP reads allowed on an explicitly user-blocked site. */
const readOnlyCdp =
  /^(Accessibility\.(get|query)|DOM\.(get|describe|query|resolve|request|push|enable|disable)|DOMSnapshot\.|CSS\.(get|enable|disable)|Page\.(get|capture|navigate|reload|enable|disable)|Log\.|Network\.(get|enable|disable)|Runtime\.(enable|disable|getProperties|releaseObject)|Emulation\.(clear|canEmulate))/;
const clipLabel = (value: string) =>
  value.length > 16 ? `${value.slice(0, 15)}…` : value;
/** Short label for a Playwright locator: its accessible name or text when it has one. */
function describeLocator(locator: string) {
  const match =
    /name:\s*'([^']*)'/.exec(locator) ??
    /getBy(?:Text|Label|Placeholder|Title|AltText)\('([^']*)'/.exec(locator);
  return match ? JSON.stringify(clipLabel(match[1])) : "";
}
/** URL of the iframe under a viewport point (one level), if the point is on an iframe. */
async function frameUrlAt(page: Page, point: Vec2) {
  const handle = await page
    .evaluateHandle(([x, y]) => document.elementFromPoint(x, y), point)
    .catch(() => undefined);
  const element = handle?.asElement();
  const frame = element ? await element.contentFrame().catch(() => null) : null;
  await handle?.dispose();
  return frame?.url();
}
/** URL of the iframe holding keyboard focus (one level), if focus is inside an iframe. */
async function focusedFrameUrl(page: Page) {
  const handle = await page
    .evaluateHandle(() => document.activeElement)
    .catch(() => undefined);
  const element = handle?.asElement();
  const frame = element ? await element.contentFrame().catch(() => null) : null;
  await handle?.dispose();
  return frame?.url();
}
async function focusedSecure(page: Page) {
  return page
    .evaluate(
      () =>
        document.activeElement instanceof HTMLInputElement &&
        document.activeElement.type === "password",
    )
    .catch(() => false);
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
      taskId?: string;
    }) => Promise<unknown>,
    private readonly scope?: CellScope,
  ) {}
  private permit() {
    if (this.scope && !this.scope.current()) throw new Error(backgroundRefusal);
  }
  async listBrowsers(options: Options = {}) {
    const items = (await visibleEndpoints()).map((entry) => ({
      id: entry.id,
      name: entry.name,
      family: "chromium",
      type: entry.isolated ? "isolated" : "extension",
      metadata: { extensionInstanceId: entry.id },
    }));
    if (options.emit !== false)
      this.emit({ type: "text", text: JSON.stringify(items) });
    return items;
  }
  private async endpoint(id?: string): Promise<Endpoint> {
    const all = await visibleEndpoints();
    // An isolated browser is selected only by its exact id: it never shadows the user's Chrome.
    const matches = id
      ? all.filter(
          (entry) =>
            entry.id === id ||
            (!entry.isolated &&
              (entry.name.toLowerCase() === id.toLowerCase() ||
                (id === "chrome" && entry.name === "Chrome"))),
        )
      : all.filter((entry) => !entry.isolated);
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
      : await visibleEndpoints();
    const result: TabInfo[] = [];
    for (const entry of entries) {
      const data = await rpc(entry, "MacOSComputerUse.listTabs");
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
  /** `{isolated: true}` opens this task's isolated managed profile (see isolatedBrowser). */
  async getBrowser(
    options: {
      id?: string;
      extensionInstanceId?: string;
      url?: string;
      isolated?: boolean;
      visible?: boolean;
    } = {},
  ) {
    return options.isolated
      ? this.isolatedBrowser(options)
      : this.browserFor(options);
  }
  private async browserFor(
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
    const control = async (
      method: string,
      params: Record<string, unknown> = {},
    ) => {
      this.permit();
      const fresh = await this.endpoint(endpoint.id);
      this.permit();
      return rpc(fresh, method, params);
    };
    const list = () => this.listTabs({ browser: endpoint.id, emit: false });
    return {
      browserId: endpoint.id,
      documentation: async () => doc,
      tabs: {
        list,
        get: (id: string) => this.getTab(id, { browser: endpoint.id }),
        new: () => this.createBrowserTab(endpoint.id),
        selected: async () => {
          const result = await control("MacOSComputerUse.selectedTab");
          return result.id === undefined
            ? undefined
            : this.getTab(String(result.id), { browser: endpoint.id });
        },
      },
      user: {
        openTabs: async () => (await control("MacOSComputerUse.userTabs")).tabs,
        claimTab: (tab: string | { id: string }) =>
          this.getTab(typeof tab === "string" ? tab : tab.id, {
            browser: endpoint.id,
          }),
      },
      history: async (
        options: {
          from?: string | Date;
          to?: string | Date;
          limit?: number;
          queries?: string[];
        } = {},
      ) => {
        const from =
          options.from === undefined
            ? undefined
            : new Date(options.from).getTime();
        const to =
          options.to === undefined ? undefined : new Date(options.to).getTime();
        if (
          (from !== undefined && !Number.isFinite(from)) ||
          (to !== undefined && !Number.isFinite(to)) ||
          (from !== undefined && to !== undefined && from > to)
        )
          throw new TypeError("Invalid history date range");
        return (
          await control("MacOSComputerUse.history", { ...options, from, to })
        ).entries;
      },
      nameSession: async (name: string) => {
        if (typeof name !== "string" || !name.trim() || name.length > 100)
          throw new TypeError("Session name must contain 1 to 100 characters");
        await control("MacOSComputerUse.nameSession", { name });
      },
      capabilities: capabilities({
        viewport: {
          description: "Viewport overrides for tabs controlled by this task.",
          api: {
            documentation: async () =>
              "set({width,height}) applies to this task's claimed tabs; reset() clears the override. New claims inherit the override.",
            set: (size: { width: number; height: number }) =>
              control("MacOSComputerUse.viewport", { ...size }),
            reset: () => control("MacOSComputerUse.viewport", { reset: true }),
          },
        },
        visibility: {
          description:
            "Read or change the visibility of this browser's normal windows.",
          api: {
            documentation: async () =>
              "get() returns whether any normal window is visible; set(boolean) minimizes or restores the browser's windows.",
            get: async () =>
              (await control("MacOSComputerUse.visibility", {})).visible,
            set: (visible: boolean) =>
              control("MacOSComputerUse.visibility", { visible }),
          },
        },
      }),
    };
  }
  private isolatedLaunch?: Promise<{
    id: string;
    close: () => Promise<boolean>;
  }>;
  /**
   * A fresh, logged-out Chrome for Testing profile for this task (one per task, reused until turn
   * end). Headless only: a visible window would take the user's focus.
   */
  private async isolatedBrowser(options: { visible?: boolean }) {
    if (options.visible)
      throw new Error(
        "isolated_visible_unsupported: the isolated browser runs headless; a visible window would take the user's focus",
      );
    this.permit();
    let running = await this.isolatedLaunch?.catch(() => undefined);
    if (
      running &&
      !(await visibleEndpoints()).some((entry) => entry.id === running?.id)
    )
      running = undefined;
    if (!running) {
      this.isolatedLaunch = launchIsolatedBrowser(taskId, async (profile) => {
        const entry = (await endpoints()).find(
          (item) =>
            item.isolated?.profile === profile &&
            item.isolated.taskId === taskId,
        );
        return entry?.id;
      }).then((browser) => ({ id: browser.browserId, close: browser.close }));
      running = await this.isolatedLaunch;
    }
    const launched = running;
    const browser = await this.browserFor({ id: launched.id });
    return {
      ...browser,
      isolated: true,
      close: async () => {
        this.permit();
        if (
          this.isolatedLaunch &&
          (await this.isolatedLaunch.catch(() => undefined)) === launched
        )
          this.isolatedLaunch = undefined;
        return launched.close();
      },
    };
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
      taskId,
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
        async (method, params) => {
          const endpoint = await this.endpoint(info.browserId);
          this.permit();
          return rpc(endpoint, method, params, info.id);
        },
        () => this.endpoint(info.browserId),
        this.scope,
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
          "x-macos-computer-use-task": taskId,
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
          "MacOSComputerUse.command",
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
    // Checked before the tab exists: a refusal after opening it would leave a side effect.
    this.permit();
    const result = await rpc(endpoint, "MacOSComputerUse.openTab", {
      url,
      ...options,
    });
    const tab = result.tab as { id: number };
    return this.getTab(String(tab.id), { browser: endpoint.id });
  }
}
