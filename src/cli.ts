#!/usr/bin/env node
// `mcu`: the worker's methods from a shell, plus doctor and the installers
// (docs/features/distribution.md). Exit codes: 0 ok, 1 error, 2 worker unreachable,
// 3 outcome unknown (never replay), 64 usage error, 130 interrupted.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  browserSpecs,
  detectBrowsers,
  extensionId,
  hostState,
  launcherPath,
  registerNativeHosts,
} from "./browsers.js";
import { clientIds, clientNames, installClient } from "./clients.js";
import { doctor, formatDoctor } from "./doctor.js";
import { gatewayDirectory, InstallError, layout } from "./layout.js";
import {
  bundleBuildId,
  NativeError,
  nativeRequestTimeout,
  workerAppPath,
  workerSocket,
} from "./native.js";
import { installSkill, skillTargets } from "./skills.js";
import { reachWorker, WorkerConnection } from "./worker-connection.js";

class UsageError extends Error {}
class CliFailure extends Error {
  constructor(
    public code: string,
    message: string,
    public exit: number,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Spec = {
  usage: string;
  summary: string;
  flags?: Record<string, "boolean" | "string" | "list">;
  positional?: [min: number, max: number];
};
const selectorFlags: Spec["flags"] = {
  role: "string",
  title: "string",
  description: "string",
  label: "string",
  value: "string",
  exact: "boolean",
  nth: "string",
  limit: "string",
  depth: "string",
  element: "string",
};
const deliveryFlags: Spec["flags"] = { foreground: "boolean" };
/** One user-facing line for the activity timeline (docs/features/activity.md). */
const summaryFlag: Spec["flags"] = { summary: "string" };
const commands: Record<string, Spec> = {
  permissions: {
    usage: "mcu permissions [--recheck-capture]",
    summary:
      "Accessibility, Screen Recording and capability status (no prompts).",
    flags: { "recheck-capture": "boolean" },
  },
  apps: {
    usage: "mcu apps [--all]",
    summary:
      "Running and installed apps; --all adds menu-bar and system UI processes.",
    flags: { all: "boolean" },
  },
  observe: {
    usage:
      "mcu observe <app> [--limit N] [--depth N] [--window ID] [--menu-bar]",
    summary: "The app's accessibility tree.",
    flags: {
      limit: "string",
      depth: "string",
      window: "string",
      "menu-bar": "boolean",
    },
    positional: [1, 1],
  },
  screenshot: {
    usage: "mcu screenshot <app> --out FILE.png [--window ID] [--force]",
    summary: "Capture one app window to a PNG file.",
    flags: { out: "string", window: "string", force: "boolean" },
    positional: [1, 1],
  },
  click: {
    usage:
      "mcu click <app> (--role R --title T --label L --description D --value V [--exact] [--nth N] | --x X --y Y) [--button left|right|middle] [--count N] [--foreground] [--summary TEXT]",
    summary:
      "Observe, find one element by attributes (or a window point), click it.",
    flags: {
      ...selectorFlags,
      ...deliveryFlags,
      ...summaryFlag,
      x: "string",
      y: "string",
      button: "string",
      count: "string",
    },
    positional: [1, 1],
  },
  type: {
    usage: "mcu type <app> <text> [--foreground] [--summary TEXT]",
    summary: "Type Unicode text into the app's focused field (no clipboard).",
    flags: { ...deliveryFlags, ...summaryFlag },
    positional: [2, 2],
  },
  set: {
    usage:
      "mcu set <app> <text> (--role R --title T --label L ... [--nth N]) [--summary TEXT]",
    summary: "Replace one field's value through Accessibility.",
    flags: { ...selectorFlags, ...summaryFlag },
    positional: [2, 2],
  },
  key: {
    usage:
      "mcu key <app> <keys> [--foreground] [--summary TEXT]   (e.g. cmd+s, enter, shift+tab)",
    summary: "Press a key or shortcut in the app.",
    flags: { ...deliveryFlags, ...summaryFlag },
    positional: [2, 2],
  },
  scroll: {
    usage:
      "mcu scroll <app> [selector | --x X --y Y] [--direction up|down|left|right] [--amount PX] [--foreground] [--summary TEXT]",
    summary:
      "Scroll at an element (default: the first scroll area) or a point.",
    flags: {
      ...selectorFlags,
      ...deliveryFlags,
      ...summaryFlag,
      x: "string",
      y: "string",
      direction: "string",
      amount: "string",
    },
    positional: [1, 1],
  },
  wait: {
    usage:
      "mcu wait [<app>] (--appears|--disappears|--enabled|--focused [selector] | --window-created|--window-closed [--type sheet|dialog|window] | --launched BUNDLE | --terminated [BUNDLE] | --settle [--quiet MS] | --file PATH [--stable] | --condition JSON ...) [--all] [--timeout MS]",
    summary:
      "Block until UI, app, visual or file conditions hold (event-driven).",
    flags: {
      ...selectorFlags,
      appears: "boolean",
      disappears: "boolean",
      enabled: "boolean",
      focused: "boolean",
      "window-created": "boolean",
      "window-closed": "boolean",
      type: "string",
      launched: "string",
      terminated: "boolean",
      bundle: "string",
      settle: "boolean",
      quiet: "string",
      file: "string",
      stable: "boolean",
      condition: "list",
      all: "boolean",
      timeout: "string",
    },
    positional: [0, 2],
  },
  menu: {
    usage:
      'mcu menu <app> [--menu NAME] [--depth N]   |   mcu menu <app> "File > Export…" [--summary TEXT]',
    summary:
      "List the app's menu bar, or invoke one command in the background.",
    flags: { menu: "string", depth: "string", limit: "string", ...summaryFlag },
    positional: [1, 2],
  },
  layout: {
    usage: "mcu layout [--limit N]",
    summary: "Displays, Spaces, windows and where the user works.",
    flags: { limit: "string" },
  },
  doctor: {
    usage: "mcu doctor [--no-launch] [--passive]",
    summary:
      "Check installation, signature, live grants, worker, browsers, gateway (exit 0/1/2).",
    flags: { passive: "boolean" },
  },
  "install-client": {
    usage: `mcu install-client <${clientIds.join("|")}> [--dry-run] [--gateway] [--force] [--node PATH] [--name NAME]`,
    summary:
      "Add this server to an MCP client's config (idempotent, with a backup).",
    flags: {
      "dry-run": "boolean",
      gateway: "boolean",
      force: "boolean",
      node: "string",
      name: "string",
    },
    positional: [1, 1],
  },
  "install-skill": {
    usage: "mcu install-skill [claude|codex|all] [--dry-run] [--force]",
    summary:
      "Install the agent skill into Claude Code's and Codex's skill folders.",
    flags: { "dry-run": "boolean", force: "boolean" },
    positional: [0, 1],
  },
  "install-browser": {
    usage:
      "mcu install-browser [--browser ID ...] [--all] [--replace] [--dry-run] [--node PATH]",
    summary:
      "Register the extension's native host for installed Chromium browsers.",
    flags: {
      browser: "list",
      all: "boolean",
      replace: "boolean",
      "dry-run": "boolean",
      node: "string",
    },
  },
  browsers: {
    usage: "mcu browsers",
    summary:
      "Supported Chromium browsers: installed, registered, extensions page.",
  },
  mcp: {
    usage: "mcu mcp",
    summary: "Run the stdio MCP server (what clients launch).",
  },
  gateway: {
    usage: "mcu gateway [--status|--stop]",
    summary: "Run the gateway for per-call clients (Executor).",
    flags: { status: "boolean", stop: "boolean" },
  },
  version: { usage: "mcu version", summary: "Versions, paths and build IDs." },
  help: {
    usage: "mcu help [command]",
    summary: "This help.",
    positional: [0, 1],
  },
};
const globalFlags: Record<string, "boolean"> = {
  json: "boolean",
  "no-launch": "boolean",
  help: "boolean",
};

type Parsed = {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean | string[]>;
};

function parse(argv: string[]): Parsed {
  const [command = "help", ...rest] = argv;
  const spec = commands[command];
  if (!spec) throw new UsageError(`Unknown command "${command}".`);
  const allowed = { ...globalFlags, ...(spec.flags ?? {}) };
  const positional: string[] = [];
  const flags: Parsed["flags"] = {};
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index] as string;
    if (token === "--") {
      positional.push(...rest.slice(index + 1));
      break;
    }
    if (!token.startsWith("--") || token === "-") {
      positional.push(token);
      continue;
    }
    const [name, inline] = token.slice(2).split(/=(.*)/s, 2) as [
      string,
      string | undefined,
    ];
    const kind = allowed[name];
    if (!kind) throw new UsageError(`Unknown option --${name} for ${command}.`);
    if (kind === "boolean") {
      if (inline !== undefined)
        throw new UsageError(`--${name} takes no value.`);
      flags[name] = true;
      continue;
    }
    const value = inline ?? rest[++index];
    if (value === undefined) throw new UsageError(`--${name} needs a value.`);
    if (kind === "list")
      flags[name] = [...((flags[name] as string[]) ?? []), value];
    else flags[name] = value;
  }
  const [min, max] = spec.positional ?? [0, 0];
  if (positional.length < min || positional.length > max)
    throw new UsageError(
      `${command} takes ${min === max ? min : `${min}–${max}`} argument(s).`,
    );
  return { command, positional, flags };
}

const text = (flags: Parsed["flags"], name: string) =>
  typeof flags[name] === "string" ? (flags[name] as string) : undefined;
function integer(
  flags: Parsed["flags"],
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = text(flags, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new UsageError(`--${name} must be an integer from ${min} to ${max}.`);
  return value;
}
function number(flags: Parsed["flags"], name: string): number | undefined {
  const raw = text(flags, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value))
    throw new UsageError(`--${name} must be a number.`);
  return value;
}
function oneOf<T extends string>(
  flags: Parsed["flags"],
  name: string,
  values: readonly T[],
  fallback: T,
): T {
  const raw = text(flags, name) ?? fallback;
  if (!values.includes(raw as T))
    throw new UsageError(`--${name} must be one of ${values.join(", ")}.`);
  return raw as T;
}

// ---------------------------------------------------------------- worker access

let connection: WorkerConnection | undefined;
/** Sent with every request: the timeline names this client "mcu"; mutations add --summary. */
const activityClient = { activityClient: { name: "mcu" } };
let summary: { summary?: string } = {};
async function worker(flags: Parsed["flags"]): Promise<WorkerConnection> {
  if (connection) return connection;
  // The CLI always uses the daemon: a stdio worker would die with this process.
  delete process.env.MACOS_COMPUTER_USE_WORKER_MODE;
  const reach = await reachWorker(flags["no-launch"] !== true);
  if (!reach.reachable)
    throw new CliFailure(
      reach.code === "worker_missing" ? "worker_missing" : "worker_unreachable",
      `Worker not reachable at ${workerSocket()}: ${reach.message}`,
      2,
    );
  try {
    connection = await WorkerConnection.connect();
  } catch (error) {
    throw new CliFailure(
      "worker_unreachable",
      error instanceof Error ? error.message : String(error),
      2,
    );
  }
  return connection;
}

/** A read: errors are ordinary failures. */
async function read(
  flags: Parsed["flags"],
  method: string,
  args: Record<string, unknown> = {},
  timeoutMs = 60000,
) {
  const target = await worker(flags);
  try {
    return await target.request(
      method,
      { ...args, ...activityClient },
      timeoutMs,
    );
  } catch (error) {
    throw asFailure(error, false);
  }
}

/** A mutation: a lost answer means the outcome is unknown, never retried. */
async function mutate(
  target: WorkerConnection,
  method: string,
  args: Record<string, unknown>,
  // The same deadline the MCP server gives the worker for this request.
  timeoutMs = nativeRequestTimeout(args),
) {
  try {
    // One command per connection: an action's next observation could never be used.
    return await target.request(
      method,
      {
        ...args,
        ...(method === "act" ? { successor: false } : {}),
        ...activityClient,
        ...summary,
      },
      timeoutMs,
    );
  } catch (error) {
    throw asFailure(error, true);
  }
}

function asFailure(error: unknown, mutation: boolean): CliFailure {
  if (error instanceof CliFailure) return error;
  if (error instanceof NativeError) {
    if (
      mutation &&
      [
        "worker_timeout",
        "worker_disconnected",
        "worker_protocol_error",
      ].includes(error.code)
    )
      return new CliFailure(
        "outcome_unknown",
        `${error.message} The action may or may not have happened: observe before deciding; never replay it automatically.`,
        3,
        { cause: error.code },
      );
    return new CliFailure(error.code, error.message, 1, error.details);
  }
  return new CliFailure(
    "cli_error",
    error instanceof Error ? error.message : String(error),
    1,
  );
}

// ---------------------------------------------------------------- selectors

type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  depth: number;
  secure?: boolean;
  enabled?: boolean;
  focused?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = {
  observationId: string;
  app: { name?: string; bundleId?: string; pid?: number };
  elements: Element[];
  truncated: boolean;
  windows: { windowId: number }[];
};
type Selector = {
  role?: string;
  title?: string;
  description?: string;
  label?: string;
  value?: string;
  exact: boolean;
  nth?: number;
};

const normalizeRole = (role: string) =>
  role.startsWith("AX")
    ? role
    : `AX${role.charAt(0).toUpperCase()}${role.slice(1)}`;

function selectorOf(flags: Parsed["flags"]): Selector | undefined {
  if (flags.element !== undefined)
    throw new UsageError(
      "--element is not accepted: element IDs belong to one worker connection and do not carry between mcu commands. Select by --role/--title/--label/--description/--value instead.",
    );
  const selector: Selector = {
    role: text(flags, "role") && normalizeRole(text(flags, "role") as string),
    title: text(flags, "title"),
    description: text(flags, "description"),
    label: text(flags, "label"),
    value: text(flags, "value"),
    exact: flags.exact === true,
    nth: integer(flags, "nth", 1, 10000),
  };
  const any = [
    selector.role,
    selector.title,
    selector.description,
    selector.label,
    selector.value,
  ].some((item) => item !== undefined);
  if (!any && selector.nth !== undefined)
    throw new UsageError("--nth needs a selector.");
  return any ? selector : undefined;
}

function matches(element: Element, selector: Selector): boolean {
  const same = (actual: string, wanted?: string) =>
    wanted === undefined ||
    (selector.exact ? actual === wanted : actual.includes(wanted));
  if (selector.role !== undefined && element.role !== selector.role)
    return false;
  if (!same(element.title, selector.title)) return false;
  if (!same(element.description, selector.description)) return false;
  if (
    selector.label !== undefined &&
    !same(element.title, selector.label) &&
    !same(element.description, selector.label)
  )
    return false;
  if (
    selector.value !== undefined &&
    (element.secure || !same(element.value, selector.value))
  )
    return false;
  return true;
}

const describe = (element: Element) =>
  `${element.role}${element.title ? ` "${element.title}"` : ""}${element.description && element.description !== element.title ? ` (${element.description})` : ""}`;

function pick(observation: Observation, selector: Selector): Element {
  const found = observation.elements.filter((element) =>
    matches(element, selector),
  );
  if (found.length === 0)
    throw new CliFailure(
      "element_not_found",
      `No element matches${observation.truncated ? "; the observation was truncated, so try a larger --limit or --depth" : ""}. Nothing was dispatched.`,
      1,
      {
        truncated: observation.truncated,
        elements: observation.elements.length,
      },
    );
  if (selector.nth !== undefined) {
    const chosen = found[selector.nth - 1];
    if (!chosen)
      throw new CliFailure(
        "element_not_found",
        `Only ${found.length} element(s) match; --nth ${selector.nth} does not exist.`,
        1,
      );
    return chosen;
  }
  if (found.length > 1)
    throw new CliFailure(
      "ambiguous_element",
      `${found.length} elements match; narrow the selector or pass --nth. Nothing was dispatched.`,
      1,
      {
        candidates: found.slice(0, 10).map((element, index) => ({
          nth: index + 1,
          element: describe(element),
          bounds: element.bounds,
        })),
      },
    );
  return found[0] as Element;
}

async function observeFor(
  target: WorkerConnection,
  app: string,
  flags: Parsed["flags"],
): Promise<Observation> {
  try {
    return (await target.request("observe", {
      app,
      limit: integer(flags, "limit", 1, 2000) ?? 500,
      depth: integer(flags, "depth", 1, 30) ?? 14,
    })) as unknown as Observation;
  } catch (error) {
    throw asFailure(error, false);
  }
}

function delivery(flags: Parsed["flags"]) {
  return { delivery: flags.foreground === true ? "foreground" : "background" };
}

function point(flags: Parsed["flags"]): { x: number; y: number } | undefined {
  const x = number(flags, "x");
  const y = number(flags, "y");
  if ((x === undefined) !== (y === undefined))
    throw new UsageError("--x and --y go together.");
  return x === undefined || y === undefined ? undefined : { x, y };
}

// ---------------------------------------------------------------- commands

type Output = { data: Record<string, unknown>; text: string };

function formatObservation(observation: Observation): string {
  const lines = observation.elements.map((element) => {
    const parts = [
      `${"  ".repeat(Math.max(0, element.depth - 1))}${element.role}`,
    ];
    if (element.title) parts.push(JSON.stringify(element.title));
    if (element.description && element.description !== element.title)
      parts.push(`(${element.description})`);
    if (element.value)
      parts.push(
        `value=${JSON.stringify(element.value.length > 80 ? `${element.value.slice(0, 80)}…` : element.value)}`,
      );
    if (element.focused) parts.push("focused");
    if (element.enabled === false) parts.push("disabled");
    return parts.join(" ");
  });
  const app = observation.app;
  return [
    `${app.name ?? "app"} (${app.bundleId ?? ""}) pid ${app.pid ?? "?"} · ${observation.elements.length} elements${observation.truncated ? " · truncated" : ""}`,
    ...lines.slice(1),
  ].join("\n");
}

const dispatched = (what: string, result: Record<string, unknown>): Output => ({
  data: result,
  text: `Dispatched ${what}; not verified. Observe to confirm the effect.`,
});

async function runWorkerCommand(parsed: Parsed): Promise<Output> {
  const { command, positional, flags } = parsed;
  const app = positional[0] as string;
  const line = text(flags, "summary");
  summary = line ? { summary: line } : {};
  switch (command) {
    case "permissions": {
      const data = await read(
        flags,
        "permissions",
        flags["recheck-capture"] ? { recheckScreenCapture: true } : {},
        15000,
      );
      return {
        data,
        text: `Accessibility: ${data.accessibility ? "allowed" : "not allowed"}\nScreen Recording: ${data.screenRecording ? "allowed" : "not allowed"}${data.screenRecording ? ` (capture ${(data.screenCapture as { state?: string })?.state ?? "unknown"})` : ""}\nWorker: pid ${data.pid}, build ${data.buildId}`,
      };
    }
    case "apps": {
      const data = await read(flags, "list_apps", {
        includeBackground: flags.all === true,
      });
      const apps = data.apps as {
        name: string;
        bundleId: string;
        pid: number;
        isRunning?: boolean;
        kind?: string;
      }[];
      return {
        data,
        text: apps
          .map(
            (item) =>
              `${item.pid ? String(item.pid).padStart(6) : "     -"}  ${item.name}  ${item.bundleId}${item.kind && item.kind !== "regular" ? `  [${item.kind}]` : ""}`,
          )
          .join("\n"),
      };
    }
    case "observe": {
      const data = (await read(flags, "observe", {
        app,
        limit: integer(flags, "limit", 1, 2000) ?? 500,
        depth: integer(flags, "depth", 1, 30) ?? 14,
        ...(flags.window
          ? { windowId: integer(flags, "window", 1, 2 ** 31) }
          : {}),
        ...(flags["menu-bar"] ? { includeMenuBar: true } : {}),
      })) as unknown as Observation;
      return {
        data: data as unknown as Record<string, unknown>,
        text: formatObservation(data),
      };
    }
    case "screenshot": {
      const out = text(flags, "out");
      if (!out) throw new UsageError("--out FILE.png is required.");
      const path = resolve(out);
      if (!existsSync(dirname(path)))
        throw new CliFailure(
          "invalid_output",
          `${dirname(path)} does not exist.`,
          1,
        );
      if (existsSync(path) && flags.force !== true)
        throw new CliFailure(
          "output_exists",
          `${path} exists; pass --force to replace it.`,
          1,
        );
      const data = await read(flags, "screenshot", {
        app,
        ...(flags.window
          ? { windowId: integer(flags, "window", 1, 2 ** 31) }
          : {}),
      });
      if (typeof data.data !== "string" || data.mimeType !== "image/png")
        throw new CliFailure(
          "capture_failed",
          "The worker returned no PNG.",
          1,
        );
      const bytes = Buffer.from(data.data, "base64");
      const temporary = resolve(
        dirname(path),
        `.${randomBytes(6).toString("hex")}.mcu-tmp.png`,
      );
      try {
        await writeFile(temporary, bytes, { flag: "wx" });
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      const { data: _bytes, ...metadata } = data;
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      return {
        data: { ...metadata, path, bytes: bytes.length, width, height },
        text: `${path} (${width}×${height}, ${bytes.length} bytes, window ${metadata.windowId})`,
      };
    }
    case "click":
    case "scroll":
    case "set": {
      const selector = selectorOf(flags);
      const at = command === "set" ? undefined : point(flags);
      if (selector && at)
        throw new UsageError("Use a selector or --x/--y, not both.");
      if (command === "click" && !selector && !at)
        throw new UsageError("click needs a selector or --x and --y.");
      if (command === "set" && !selector)
        throw new UsageError("set needs a selector.");
      const target = await worker(flags);
      const observation = await observeFor(target, app, flags);
      let element: Element | undefined;
      if (selector) element = pick(observation, selector);
      else if (command === "scroll" && !at) {
        element = observation.elements.find(
          (item) => item.role === "AXScrollArea",
        );
        if (!element)
          throw new CliFailure(
            "element_not_found",
            "The app shows no scroll area; pass a selector or --x/--y.",
            1,
          );
      }
      const base = {
        observationId: observation.observationId,
        ...(element ? { elementId: element.elementId } : at),
      };
      if (command === "click") {
        const result = await mutate(target, "act", {
          ...base,
          ...delivery(flags),
          operation: "click",
          button: oneOf(
            flags,
            "button",
            ["left", "right", "middle"] as const,
            "left",
          ),
          count: integer(flags, "count", 1, 3) ?? 1,
        });
        return dispatched(
          `click on ${element ? describe(element) : `(${at?.x}, ${at?.y})`}`,
          { ...result, target: element ? describe(element) : at },
        );
      }
      if (command === "set") {
        const result = await mutate(target, "act", {
          ...base,
          operation: "set_value",
          text: positional[1],
        });
        return dispatched(`value change on ${describe(element as Element)}`, {
          ...result,
          target: describe(element as Element),
        });
      }
      const result = await mutate(target, "act", {
        ...base,
        ...delivery(flags),
        operation: "scroll",
        direction: oneOf(
          flags,
          "direction",
          ["up", "down", "left", "right"] as const,
          "down",
        ),
        amount: integer(flags, "amount", 1, 3000) ?? 300,
      });
      return dispatched(
        `scroll at ${element ? describe(element) : `(${at?.x}, ${at?.y})`}`,
        result,
      );
    }
    case "type":
    case "key": {
      if (!positional[1])
        throw new UsageError(
          `${command} needs ${command === "type" ? "text" : "keys"}.`,
        );
      const target = await worker(flags);
      const observation = await observeFor(target, app, {
        limit: "1",
        depth: "1",
      });
      const result = await mutate(target, "act", {
        observationId: observation.observationId,
        ...delivery(flags),
        operation: command === "type" ? "type_text" : "press_key",
        ...(command === "type"
          ? { text: positional[1] }
          : { key: positional[1] }),
      });
      return dispatched(
        command === "type"
          ? `${positional[1].length} characters`
          : positional[1],
        result,
      );
    }
    case "menu": {
      if (positional[1] === undefined) {
        const data = await read(flags, "menu", {
          app,
          ...(text(flags, "menu") ? { menu: text(flags, "menu") } : {}),
          ...(flags.depth ? { depth: integer(flags, "depth", 1, 6) } : {}),
          ...(flags.limit ? { limit: integer(flags, "limit", 1, 2000) } : {}),
        });
        const rows =
          (data.items as {
            title: string;
            depth: number;
            shortcut?: string;
            enabled?: boolean;
            checked?: boolean;
            hasSubmenu: boolean;
          }[]) ?? [];
        return {
          data,
          text: rows
            .map(
              (row) =>
                `${"  ".repeat(row.depth)}${row.title}${row.hasSubmenu && row.depth > 0 ? " >" : ""}${row.shortcut ? `  ${row.shortcut}` : ""}${row.checked ? "  [checked]" : ""}${row.enabled === false ? "  [disabled]" : ""}`,
            )
            .join("\n"),
        };
      }
      const path = positional[1].split(">").map((part) => part.trim());
      if (path.some((part) => !part) || path.length > 8)
        throw new UsageError('Menu path looks like "File > Export…".');
      const target = await worker(flags);
      const observation = await observeFor(target, app, {
        limit: "1",
        depth: "1",
      });
      const result = await mutate(target, "act", {
        observationId: observation.observationId,
        path,
        operation: "menu_invoke",
      });
      return dispatched(`menu command ${path.join(" > ")}`, result);
    }
    case "layout": {
      const data = await read(flags, "macos_layout", {
        limit: integer(flags, "limit", 1, 1000) ?? 200,
      });
      const displays = (data.displays as unknown[] | undefined)?.length ?? 0;
      const windows = (data.windows as unknown[] | undefined)?.length ?? 0;
      return {
        data,
        text: `${displays} display(s), ${windows} window(s). Use --json for the full layout.`,
      };
    }
    case "wait": {
      const conditions = waitConditions(flags);
      const timeoutMs = integer(flags, "timeout", 0, 120000) ?? 10000;
      const target = await worker(flags);
      const data = await target
        .request(
          "wait",
          {
            ...(app ? { app } : {}),
            conditions,
            mode: flags.all === true ? "all" : "any",
            timeoutMs,
            observe: false,
          },
          nativeRequestTimeout({ timeoutMs }),
        )
        .catch((error) => {
          throw asFailure(error, false);
        });
      return {
        data,
        text: `Matched condition(s) ${(data.matchedConditions as number[]).join(", ")} after ${data.elapsedMs} ms (${data.trigger}).`,
      };
    }
  }
  throw new UsageError(`Unknown command "${command}".`);
}

function waitConditions(flags: Parsed["flags"]): Record<string, unknown>[] {
  const conditions: Record<string, unknown>[] = [];
  for (const raw of (flags.condition as string[] | undefined) ?? []) {
    try {
      conditions.push(JSON.parse(raw));
    } catch {
      throw new UsageError(`--condition is not JSON: ${raw}`);
    }
  }
  const states = (
    ["appears", "disappears", "enabled", "focused"] as const
  ).filter((state) => flags[state] === true);
  if (states.length > 1)
    throw new UsageError(
      "Choose one of --appears, --disappears, --enabled, --focused.",
    );
  if (states.length === 1) {
    if (flags.element !== undefined) selectorOf(flags);
    const match: Record<string, unknown> = {};
    if (text(flags, "role"))
      match.role = normalizeRole(text(flags, "role") as string);
    for (const key of ["title", "description", "value"] as const)
      if (text(flags, key)) match[key] = text(flags, key);
    if (text(flags, "label"))
      throw new UsageError(
        "wait matches --title or --description, not --label.",
      );
    if (flags.exact === true) match.exact = true;
    if (Object.keys(match).filter((key) => key !== "exact").length === 0)
      throw new UsageError(
        `--${states[0]} needs --role, --title, --description or --value.`,
      );
    conditions.push({ kind: "element", state: states[0], match });
  }
  for (const event of ["created", "closed"] as const)
    if (flags[`window-${event}`] === true)
      conditions.push({
        kind: "window",
        event,
        ...(text(flags, "type")
          ? {
              type: oneOf(
                flags,
                "type",
                ["any", "window", "sheet", "dialog"] as const,
                "any",
              ),
            }
          : {}),
        ...(text(flags, "title") && states.length === 0
          ? { title: text(flags, "title") }
          : {}),
      });
  if (text(flags, "launched"))
    conditions.push({
      kind: "app",
      event: "launched",
      bundleId: text(flags, "launched"),
    });
  if (flags.terminated === true)
    conditions.push({
      kind: "app",
      event: "terminated",
      ...(text(flags, "bundle") ? { bundleId: text(flags, "bundle") } : {}),
    });
  if (flags.settle === true)
    conditions.push({
      kind: "visualSettle",
      ...(flags.quiet ? { quietMs: integer(flags, "quiet", 100, 10000) } : {}),
    });
  if (text(flags, "file")) {
    const path = resolve(text(flags, "file") as string);
    conditions.push({
      kind: "file",
      path,
      state: flags.stable === true ? "stable" : "exists",
    });
  }
  if (conditions.length === 0)
    throw new UsageError("wait needs at least one condition.");
  return conditions;
}

async function runOtherCommand(parsed: Parsed): Promise<Output> {
  const { command, positional, flags } = parsed;
  switch (command) {
    case "doctor": {
      const report = await doctor({
        launch: flags["no-launch"] !== true,
        passive: flags.passive === true,
      });
      process.exitCode = report.exitCode;
      return {
        data: report as unknown as Record<string, unknown>,
        text: formatDoctor(report),
      };
    }
    case "install-client": {
      const client = positional[0] as (typeof clientIds)[number];
      if (!clientIds.includes(client))
        throw new UsageError(
          `Unknown client "${client}". Use ${clientIds.join(", ")}.`,
        );
      const result = await installClient(client, {
        dryRun: flags["dry-run"] === true,
        gateway: flags.gateway === true,
        force: flags.force === true,
        node: text(flags, "node"),
        name: text(flags, "name"),
      });
      return {
        data: result as unknown as Record<string, unknown>,
        text: [
          `${clientNames[client]}: ${result.action}${flags["dry-run"] ? " (dry run, nothing written)" : ""} ${result.path}`,
          `  ${result.launch.command} ${result.launch.args.join(" ")}`,
          ...(result.backup ? [`  backup ${result.backup}`] : []),
          ...result.notes.map((note) => `  ${note}`),
          ...(result.action !== "unchanged" && !flags["dry-run"]
            ? [`  Restart ${clientNames[client]} to load it.`]
            : []),
        ].join("\n"),
      };
    }
    case "install-skill": {
      const choice = positional[0] ?? "all";
      const targets = choice === "all" ? [...skillTargets] : [choice];
      if (
        !targets.every((target) =>
          (skillTargets as readonly string[]).includes(target),
        )
      )
        throw new UsageError("install-skill takes claude, codex or all.");
      const results = [];
      for (const target of targets as (typeof skillTargets)[number][])
        results.push(
          await installSkill(target, {
            dryRun: flags["dry-run"] === true,
            force: flags.force === true,
          }),
        );
      return {
        data: { results },
        text: results
          .map(
            (result) =>
              `${result.target}: ${result.action}${flags["dry-run"] ? " (dry run)" : ""} ${result.path}${result.backup ? `\n  backup ${result.backup}` : ""}`,
          )
          .join("\n"),
      };
    }
    case "install-browser": {
      const result = await registerNativeHosts({
        browsers: flags.browser as string[] | undefined,
        all: flags.all === true,
        replace: flags.replace === true,
        dryRun: flags["dry-run"] === true,
        node: text(flags, "node"),
      });
      if (!result.ok) process.exitCode = 1;
      return {
        data: result as unknown as Record<string, unknown>,
        text: [
          `Extension ID ${result.extensionId}; launcher ${result.launcher} (${result.launcherAction})${flags["dry-run"] ? "; dry run, nothing written" : ""}`,
          ...result.results.map(
            (row) =>
              `${row.action.padEnd(12)} ${row.name}${row.installed ? "" : " (not installed)"}  ${row.manifest}${row.detail ? `\n             ${row.detail}` : ""}`,
          ),
          `Load the extension unpacked in each browser from ${result.extensionPath}`,
        ].join("\n"),
      };
    }
    case "browsers": {
      const installed = detectBrowsers();
      let id = "";
      try {
        id = extensionId();
      } catch {}
      const launcher = launcherPath();
      const rows = browserSpecs.map((spec) => {
        const app = installed.find((item) => item.id === spec.id);
        const state = hostState(spec, launcher, id);
        return {
          id: spec.id,
          name: spec.name,
          bundleId: spec.bundleId,
          installed: !!app,
          app: app?.path,
          registered: state.valid,
          ownedByThisCopy: state.owned,
          manifest: state.manifest,
          extensionsUrl: spec.extensionsUrl,
        };
      });
      return {
        data: { extensionId: id, launcher, browsers: rows },
        text: rows
          .map(
            (row) =>
              `${row.installed ? "installed" : "         "}  ${row.registered ? (row.ownedByThisCopy ? "registered" : "other copy") : "          "}  ${row.id.padEnd(16)} ${row.name}`,
          )
          .join("\n"),
      };
    }
    case "version": {
      const where = layout();
      const app = workerAppPath();
      return {
        data: {
          version: where.version,
          layout: where.kind,
          root: where.root,
          app,
          appBuildId: await bundleBuildId(app),
          node: process.version,
        },
        text: `mcu ${where.version} (${where.kind}) ${where.root}\nworker app ${app} build ${(await bundleBuildId(app)) ?? "missing"}`,
      };
    }
  }
  throw new UsageError(`Unknown command "${command}".`);
}

function help(command?: string): string {
  if (command && commands[command])
    return `${commands[command].usage}\n\n${commands[command].summary}`;
  const width = Math.max(...Object.keys(commands).map((name) => name.length));
  return [
    "mcu — macOS Computer Use from the command line",
    "",
    ...Object.entries(commands).map(
      ([name, spec]) => `  ${name.padEnd(width)}  ${spec.summary}`,
    ),
    "",
    "Options for every command: --json (one JSON document on stdout), --no-launch (never start the worker).",
    "Actions observe and act on one connection: select targets by --role/--title/--label/--description/--value.",
    "Exit codes: 0 ok, 1 error, 2 worker unreachable, 3 outcome unknown (observe; never replay), 64 usage.",
  ].join("\n");
}

const workerCommands = new Set([
  "permissions",
  "apps",
  "observe",
  "screenshot",
  "click",
  "type",
  "set",
  "key",
  "scroll",
  "wait",
  "menu",
  "layout",
]);

async function runTool(entry: "server" | "gateway", args: string[]) {
  const here = new URL(".", import.meta.url);
  const candidates = [`${entry}.js`, `${entry}.ts`].map(
    (name) => new URL(name, here),
  );
  const file = candidates.find((url) => existsSync(url));
  if (!file)
    throw new CliFailure(
      "runtime_missing",
      `No ${entry}.js beside ${here.pathname}; run bun run build.`,
      1,
    );
  process.argv = [process.argv[0] as string, file.pathname, ...args];
  // Outside a checkout gateway.js's default directory would be inside the package or app bundle.
  if (entry === "gateway")
    process.env.MACOS_COMPUTER_USE_GATEWAY_DIR ??= gatewayDirectory();
  await import(file.href);
}

async function main(argv: string[]): Promise<void> {
  const json = argv.includes("--json");
  let parsed: Parsed;
  try {
    parsed = parse(argv);
    if (parsed.flags.help === true || parsed.command === "help") {
      console.log(
        help(parsed.command === "help" ? parsed.positional[0] : parsed.command),
      );
      return;
    }
  } catch (error) {
    report(
      json,
      {
        code: "usage_error",
        message: error instanceof Error ? error.message : String(error),
      },
      64,
    );
    if (!json)
      console.error(
        `\n${help(argv[0] && commands[argv[0]] ? argv[0] : undefined)}`,
      );
    return;
  }
  if (parsed.command === "mcp") return runTool("server", []);
  if (parsed.command === "gateway")
    return runTool("gateway", [
      ...(parsed.flags.status ? ["--status"] : []),
      ...(parsed.flags.stop ? ["--stop"] : []),
    ]);
  const interrupt = () => {
    connection?.close();
    report(
      json,
      {
        code: "interrupted",
        message:
          "Interrupted; a pending action's outcome is unknown. Observe before deciding.",
      },
      130,
    );
    process.exit(130);
  };
  process.once("SIGINT", interrupt);
  try {
    const output = workerCommands.has(parsed.command)
      ? await runWorkerCommand(parsed)
      : await runOtherCommand(parsed);
    const ok = (process.exitCode ?? 0) === 0;
    if (json)
      console.log(
        JSON.stringify(
          ok
            ? { ok: true, data: output.data }
            : { ok: false, data: output.data },
          null,
          2,
        ),
      );
    else console.log(output.text);
  } catch (error) {
    if (error instanceof UsageError)
      report(json, { code: "usage_error", message: error.message }, 64);
    else if (error instanceof CliFailure)
      report(
        json,
        {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
        error.exit,
      );
    else if (error instanceof InstallError)
      report(
        json,
        {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
        error.code === "usage_error" ? 64 : 1,
      );
    else
      report(
        json,
        {
          code: "cli_error",
          message: error instanceof Error ? error.message : String(error),
        },
        1,
      );
  } finally {
    process.removeListener("SIGINT", interrupt);
    connection?.close();
  }
}

function report(
  json: boolean,
  error: { code: string; message: string; details?: Record<string, unknown> },
  exit: number,
) {
  process.exitCode = exit;
  if (json) console.log(JSON.stringify({ ok: false, error }, null, 2));
  else {
    console.error(`mcu: ${error.code}: ${error.message}`);
    const candidates = error.details?.candidates as
      | { nth: number; element: string }[]
      | undefined;
    for (const candidate of candidates ?? [])
      console.error(`  --nth ${candidate.nth}  ${candidate.element}`);
  }
}

await main(process.argv.slice(2));
