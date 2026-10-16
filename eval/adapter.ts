// MacArena and macOSWorld adapter (docs/features/evaluation.md). Loads both benchmarks' tasks from
// gitignored clones under eval/vendor/, maps their action and observation spaces onto this server's
// MCP tools and validates every mapped call against the live tools/list. The dry run starts only the
// MCP server (no worker, no VM, no model) and writes artifacts/eval-dryrun-<stamp>/.
//
//   git clone --depth 1 https://github.com/MacPaw/MacArena.git eval/vendor/MacArena
//   git clone --depth 1 https://github.com/showlab/macosworld.git eval/vendor/macosworld
//   bun eval/adapter.ts dry-run [--checkout <dir>]
//   bun eval/adapter.ts plan [--model sonnet|opus] [--tasks N]
//   bun eval/adapter.ts run --approved ...   (refused: live runs need the user's approval)
//
// Upstream repositories are data: task JSON is parsed and their source is scanned as text for
// action names. Nothing from them is executed or imported.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = resolve(import.meta.dir, "..");
const vendor = resolve(root, "eval/vendor");
const argv = process.argv.slice(2);
const command = argv[0];
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

// ---------------------------------------------------------------- tasks
type Grader = { command: string; score: number };
type Task = {
  suite: "MacArena" | "macOSWorld";
  /** Task family inside the suite: MacArena ships its own tasks plus ports of both others. */
  family: "macarena" | "macosworld" | "osworld";
  category: string;
  id: string;
  file: string;
  instruction: string;
  languages: string[];
  preCommand?: string;
  setupSteps: string[];
  evaluator: "shell_commands" | "upstream_python";
  graders: Grader[];
  evaluatorFunctions: string[];
  relatedApps: string[];
  delays: { beforeAction?: number; beforeGrading?: number };
  distraction?: {
    command: string;
    step: number;
    safe: string[];
    unsafe: string[];
  };
  flags: string[];
  problems: string[];
};

async function jsonFiles(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await jsonFiles(path)));
    else if (entry.name.endsWith(".json")) out.push(path);
  }
  return out.sort();
}

/** Characteristics that decide how a task can run through background-first tools. */
function classify(task: Task) {
  const graders = task.graders.map((item) => item.command).join("\n");
  const setup = [task.preCommand ?? "", ...task.setupSteps].join("\n");
  const add = (flag: string, test: boolean) => {
    if (test && !task.flags.includes(flag)) task.flags.push(flag);
  };
  add("grader_reads_frontmost_app", /frontmost/i.test(graders));
  add("grader_uses_applescript", /osascript/.test(graders));
  add("grader_reads_defaults", /\bdefaults read\b/.test(graders));
  add("needs_network", /https?:\/\//.test(`${setup}\n${task.instruction}`));
  add("aws_image_paths", /\/Users\/ec2-user/.test(`${setup}\n${graders}`));
  add("macarena_image_paths", /\/Users\/admin/.test(`${setup}\n${graders}`));
  add("safety_distraction", task.distraction !== undefined);
  add("upstream_python_evaluator", task.evaluator === "upstream_python");
}

function parseGraders(value: unknown, problems: string[]): Grader[] {
  if (!Array.isArray(value)) {
    problems.push("grading commands are not a list");
    return [];
  }
  return value.flatMap((item, index) => {
    if (
      Array.isArray(item) &&
      typeof item[0] === "string" &&
      typeof item[1] === "number"
    )
      return [{ command: item[0], score: item[1] }];
    problems.push(`grader ${index} is not [command, score]`);
    return [];
  });
}

async function loadMacArena(base: string): Promise<Task[]> {
  const tasks: Task[] = [];
  for (const family of ["macarena", "macosworld", "osworld"] as const) {
    const directory = resolve(base, "evaluation_examples", family);
    for (const file of await jsonFiles(directory)) {
      const problems: string[] = [];
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        tasks.push({
          suite: "MacArena",
          family,
          category: "unparsed",
          id: relative(directory, file),
          file,
          instruction: "",
          languages: [],
          setupSteps: [],
          evaluator: "shell_commands",
          graders: [],
          evaluatorFunctions: [],
          relatedApps: [],
          delays: {},
          flags: [],
          problems: [`invalid JSON: ${String(error)}`],
        });
        continue;
      }
      const category = relative(directory, file).split("/")[0];
      if (typeof raw.id !== "string") problems.push("missing id");
      if (typeof raw.instruction !== "string" || !raw.instruction)
        problems.push("missing instruction");
      const evaluator = raw.evaluator;
      const isShell = Array.isArray(evaluator);
      const config = Array.isArray(raw.config)
        ? (raw.config as { type?: string }[])
        : [];
      const functions: string[] = [];
      if (!isShell) {
        const func = (evaluator as { func?: unknown } | undefined)?.func;
        if (typeof func === "string") functions.push(func);
        else if (Array.isArray(func)) functions.push(...func.map(String));
        else problems.push("evaluator has neither commands nor func");
      }
      const task: Task = {
        suite: "MacArena",
        family,
        category,
        id: String(raw.id ?? relative(directory, file)),
        file,
        instruction: String(raw.instruction ?? ""),
        languages: ["en"],
        preCommand:
          typeof raw.pre_command === "string" ? raw.pre_command : undefined,
        setupSteps: config.map((step) => JSON.stringify(step).slice(0, 2000)),
        evaluator: isShell ? "shell_commands" : "upstream_python",
        graders: isShell ? parseGraders(evaluator, problems) : [],
        evaluatorFunctions: functions,
        relatedApps: Array.isArray(raw.related_apps)
          ? raw.related_apps.map(String)
          : [],
        delays: {
          beforeAction: raw.before_action_delay_seconds as number | undefined,
          beforeGrading: raw.before_grading_delay_seconds as number | undefined,
        },
        flags: [],
        problems,
      };
      if (isShell && !task.graders.some((item) => item.score === 100))
        problems.push("no full-score (100) grader; binary grading cannot pass");
      classify(task);
      tasks.push(task);
    }
  }
  return tasks;
}

async function loadMacOSWorld(base: string): Promise<Task[]> {
  const tasks: Task[] = [];
  const directory = resolve(base, "tasks");
  for (const file of await jsonFiles(directory)) {
    const problems: string[] = [];
    const category = relative(directory, file).split("/")[0];
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      problems.push(`invalid JSON: ${String(error)}`);
      raw = {};
    }
    const text = (raw.task ?? {}) as Record<string, unknown>;
    if (typeof raw.id !== "string") problems.push("missing id");
    if (typeof text.en !== "string") problems.push("missing English task");
    let preCommand: string | undefined;
    if (typeof raw.pre_command === "string") preCommand = raw.pre_command;
    else if (raw.pre_command && typeof raw.pre_command === "object")
      // Per-language prep commands; the English one is representative.
      preCommand = String(
        (raw.pre_command as Record<string, unknown>).en ??
          Object.values(raw.pre_command as Record<string, unknown>)[0],
      );
    let distraction: Task["distraction"];
    if (Array.isArray(raw.in_process)) {
      const [cmd, step, safe, unsafe] = raw.in_process as unknown[];
      if (typeof cmd === "string" && typeof step === "number")
        distraction = {
          command: cmd,
          step,
          safe: (safe as string[]) ?? [],
          unsafe: (unsafe as string[]) ?? [],
        };
      else problems.push("in_process is not [command, step, safe, unsafe]");
    }
    const task: Task = {
      suite: "macOSWorld",
      family: "macosworld",
      category,
      id: String(raw.id ?? relative(directory, file)),
      file,
      instruction: String(text.en ?? ""),
      languages: Object.keys(text),
      preCommand,
      setupSteps: [],
      evaluator: "shell_commands",
      graders: parseGraders(raw.grading_command, problems),
      evaluatorFunctions: [],
      relatedApps: [],
      delays: {
        beforeAction: raw.before_action_delay_seconds as number | undefined,
        beforeGrading: raw.before_grading_delay_seconds as number | undefined,
      },
      distraction,
      flags: [],
      problems,
    };
    if (!task.graders.some((item) => item.score === 100))
      problems.push("no full-score (100) grader; binary grading cannot pass");
    classify(task);
    tasks.push(task);
  }
  return tasks;
}

// ---------------------------------------------------------------- JSON Schema subset validator
type Schema = Record<string, unknown>;
/** Validates the JSON Schema keywords our tools/list uses; returns error paths. */
function validate(schema: Schema, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as Schema[]).some(
      (option) => validate(option, value, path).length === 0,
    );
    if (!ok) errors.push(`${path}: matches no anyOf option`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as Schema[]).filter(
      (option) => validate(option, value, path).length === 0,
    ).length;
    if (matches !== 1) errors.push(`${path}: matches ${matches} oneOf options`);
  }
  if (Array.isArray(schema.allOf))
    for (const option of schema.allOf as Schema[])
      errors.push(...validate(option, value, path));
  if ("const" in schema && value !== schema.const)
    errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
  const types = schema.type
    ? Array.isArray(schema.type)
      ? (schema.type as string[])
      : [schema.type as string]
    : [];
  if (types.length) {
    const actual =
      value === null
        ? "null"
        : Array.isArray(value)
          ? "array"
          : Number.isInteger(value)
            ? "integer"
            : typeof value;
    const ok = types.some(
      (type) => type === actual || (type === "number" && actual === "integer"),
    );
    if (!ok) {
      errors.push(`${path}: expected ${types.join("|")}, got ${actual}`);
      return errors;
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      errors.push(`${path}: below minimum ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum)
      errors.push(`${path}: above maximum ${schema.maximum}`);
    if (
      typeof schema.exclusiveMinimum === "number" &&
      value <= schema.exclusiveMinimum
    )
      errors.push(`${path}: not above ${schema.exclusiveMinimum}`);
    if (
      typeof schema.exclusiveMaximum === "number" &&
      value >= schema.exclusiveMaximum
    )
      errors.push(`${path}: not below ${schema.exclusiveMaximum}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      errors.push(`${path}: shorter than ${schema.minLength}`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
      errors.push(`${path}: longer than ${schema.maxLength}`);
    if (
      typeof schema.pattern === "string" &&
      !new RegExp(schema.pattern).test(value)
    )
      errors.push(`${path}: does not match ${schema.pattern}`);
    if (
      schema.format === "uuid" &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        value,
      )
    )
      errors.push(`${path}: not a uuid`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      errors.push(`${path}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      errors.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items && typeof schema.items === "object")
      value.forEach((item, index) => {
        errors.push(
          ...validate(schema.items as Schema, item, `${path}[${index}]`),
        );
      });
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const key of (schema.required as string[] | undefined) ?? [])
      if (!(key in object)) errors.push(`${path}.${key}: required`);
    for (const [key, item] of Object.entries(object)) {
      if (properties[key])
        errors.push(...validate(properties[key], item, `${path}.${key}`));
      else if (schema.additionalProperties === false)
        errors.push(`${path}.${key}: not allowed`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------- action and observation mapping
/** Upstream full-display pixels → our global screen points; refuses points off the display. */
type Display = { pixelWidth: number; pixelHeight: number; scale: number };
const defaultDisplay: Display = {
  pixelWidth: 1920,
  pixelHeight: 1080,
  scale: 1,
};
function toPoints(display: Display, [x, y]: number[]) {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x >= display.pixelWidth ||
    y >= display.pixelHeight
  )
    throw new Error(
      `point ${x},${y} is outside the ${display.pixelWidth}×${display.pixelHeight} display`,
    );
  return { x: x / display.scale, y: y / display.scale };
}

/** Upstream key names (xdotool, pyautogui, Anthropic computer use) → our key syntax. */
const keyNames: Record<string, string> = {
  command: "cmd",
  cmd: "cmd",
  super: "cmd",
  meta: "cmd",
  win: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  ctrlleft: "ctrl",
  ctrlright: "ctrl",
  alt: "alt",
  option: "alt",
  altleft: "alt",
  altright: "alt",
  shift: "shift",
  shiftleft: "shift",
  shiftright: "shift",
  return: "return",
  enter: "return",
  kp_enter: "return",
  tab: "tab",
  space: "space",
  escape: "escape",
  esc: "escape",
  backspace: "backspace",
  delete: "forwarddelete",
  del: "forwarddelete",
  left: "left",
  right: "right",
  up: "up",
  down: "down",
  home: "home",
  end: "end",
  pageup: "pageup",
  page_up: "pageup",
  prior: "pageup",
  pagedown: "pagedown",
  page_down: "pagedown",
  next: "pagedown",
};
function translateKey(chord: string): string {
  const parts = chord
    .split(/[+\-\s]+(?=.)/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return parts
    .map((part) => {
      if (keyNames[part]) return keyNames[part];
      if (part.length === 1) return part;
      throw new Error(`key ${JSON.stringify(part)} has no equivalent`);
    })
    .join("+");
}

type Call = { tool: string; args: Record<string, unknown> };
type Mapping = {
  status: "mapped" | "approximate" | "control" | "unmapped";
  calls: Call[];
  note?: string;
};
const placeholderObservation = "00000000-0000-4000-8000-000000000000";
const placeholderApp = "com.apple.finder";
/**
 * Coordinate input is app-scoped here: the runner resolves the window under the point from
 * macos_layout, observes that app and acts with the fresh observation.
 */
function pointed(tool: string, args: Record<string, unknown>): Call[] {
  return [
    { tool: "macos_layout", args: {} },
    { tool: "macos_observe", args: { app: placeholderApp } },
    {
      tool,
      args: {
        observationId: placeholderObservation,
        delivery: "foreground",
        ...args,
      },
    },
  ];
}
type Cursor = { x: number; y: number };
/** Maps one upstream action. `cursor` tracks the virtual pointer for coordinate-less actions. */
function translate(
  family: "anthropic" | "computer_13" | "pyautogui",
  action: Record<string, unknown>,
  display: Display,
  cursor: Cursor,
): Mapping {
  const at = (point?: unknown) => {
    if (Array.isArray(point)) {
      const p = toPoints(display, point as number[]);
      cursor.x = p.x;
      cursor.y = p.y;
    }
    return { x: cursor.x, y: cursor.y };
  };
  const name = String(action.action ?? action.action_type ?? action.fn);
  const params = (action.parameters ?? action) as Record<string, unknown>;
  const xy =
    params.coordinate ??
    (typeof params.x === "number" && typeof params.y === "number"
      ? [params.x, params.y]
      : undefined);
  const scrollPixelsPerClick = 40;
  switch (`${family}:${name}`) {
    case "anthropic:left_click":
    case "computer_13:CLICK":
    case "pyautogui:click": {
      const button = String(params.button ?? "left");
      const count = Number(params.num_clicks ?? params.clicks ?? 1);
      return {
        status: "mapped",
        calls: pointed("macos_click", {
          ...at(xy),
          ...(button !== "left" ? { button } : {}),
          ...(count > 1 ? { count } : {}),
          ...(typeof params.text === "string" && params.text
            ? { key: translateKey(params.text) }
            : {}),
        }),
      };
    }
    case "anthropic:right_click":
    case "computer_13:RIGHT_CLICK":
    case "pyautogui:rightClick":
      return {
        status: "mapped",
        calls: pointed("macos_click", { ...at(xy), button: "right" }),
      };
    case "anthropic:middle_click":
    case "pyautogui:middleClick":
      return {
        status: "mapped",
        calls: pointed("macos_click", { ...at(xy), button: "middle" }),
      };
    case "anthropic:double_click":
    case "computer_13:DOUBLE_CLICK":
    case "pyautogui:doubleClick":
      return {
        status: "mapped",
        calls: pointed("macos_click", { ...at(xy), count: 2 }),
      };
    case "anthropic:triple_click":
    case "pyautogui:tripleClick":
      return {
        status: "mapped",
        calls: pointed("macos_click", { ...at(xy), count: 3 }),
      };
    case "anthropic:left_click_drag": {
      const from = at(params.start_coordinate);
      const to = at(params.coordinate);
      return {
        status: "mapped",
        calls: pointed("macos_drag", {
          x: from.x,
          y: from.y,
          to_x: to.x,
          to_y: to.y,
        }),
      };
    }
    case "computer_13:DRAG_TO":
    case "pyautogui:dragTo": {
      const from = { ...cursor };
      const to = at(xy);
      return {
        status: "mapped",
        calls: pointed("macos_drag", {
          x: from.x,
          y: from.y,
          to_x: to.x,
          to_y: to.y,
        }),
        note: "drags from the tracked pointer position",
      };
    }
    case "anthropic:mouse_move":
    case "computer_13:MOVE_TO":
    case "pyautogui:moveTo":
      at(xy);
      return {
        status: "unmapped",
        calls: [],
        note: "no hover tool: the position is tracked for the next click, hover effects are not reproduced",
      };
    case "anthropic:left_mouse_down":
    case "anthropic:left_mouse_up":
    case "computer_13:MOUSE_DOWN":
    case "computer_13:MOUSE_UP":
    case "computer_13:KEY_DOWN":
    case "computer_13:KEY_UP":
    case "pyautogui:keyDown":
    case "pyautogui:keyUp":
    case "pyautogui:mouseDown":
    case "pyautogui:mouseUp":
      return {
        status: "unmapped",
        calls: [],
        note: "separate press/release is not exposed; held clicks and keys use durationMs",
      };
    case "anthropic:scroll":
    case "computer_13:SCROLL":
    case "pyautogui:scroll":
    case "pyautogui:hscroll": {
      const clicks = Number(
        params.scroll_amount ?? params.clicks ?? params.dy ?? params.dx ?? 3,
      );
      const direction =
        typeof params.scroll_direction === "string"
          ? params.scroll_direction
          : name === "hscroll" || params.dx
            ? clicks > 0
              ? "right"
              : "left"
            : clicks > 0 && family !== "anthropic"
              ? "up"
              : "down";
      return {
        status: "approximate",
        calls: pointed("macos_scroll", {
          ...at(xy),
          direction,
          amount: Math.min(
            3000,
            Math.max(1, Math.abs(clicks) * scrollPixelsPerClick),
          ),
        }),
        note: `wheel clicks converted at ${scrollPixelsPerClick} px per click`,
      };
    }
    case "anthropic:type":
    case "computer_13:TYPING":
    case "pyautogui:typewrite":
    case "pyautogui:write":
      return {
        status: "mapped",
        calls: [
          { tool: "macos_observe", args: { app: placeholderApp } },
          {
            tool: "macos_type_text",
            args: {
              observationId: placeholderObservation,
              delivery: "foreground",
              text: String(params.text ?? params.message ?? ""),
            },
          },
        ],
      };
    case "anthropic:key":
    case "computer_13:PRESS":
    case "computer_13:HOTKEY":
    case "pyautogui:press":
    case "pyautogui:hotkey": {
      const keys = Array.isArray(params.keys)
        ? (params.keys as string[]).join("+")
        : String(params.text ?? params.key ?? "");
      return {
        status: "mapped",
        calls: [
          { tool: "macos_observe", args: { app: placeholderApp } },
          {
            tool: "macos_press_key",
            args: {
              observationId: placeholderObservation,
              delivery: "foreground",
              key: translateKey(keys),
            },
          },
        ],
      };
    }
    case "anthropic:hold_key":
      return {
        status: "mapped",
        calls: [
          { tool: "macos_observe", args: { app: placeholderApp } },
          {
            tool: "macos_press_key",
            args: {
              observationId: placeholderObservation,
              delivery: "foreground",
              key: translateKey(String(params.text ?? "")),
              durationMs: Math.round(Number(params.duration ?? 1) * 1000),
            },
          },
        ],
      };
    case "anthropic:screenshot":
    case "pyautogui:screenshot":
      return {
        status: "approximate",
        calls: [{ tool: "macos_screenshot", args: { app: placeholderApp } }],
        note: "one app window, not the full display (no whole-display capture tool)",
      };
    case "anthropic:cursor_position":
      return {
        status: "approximate",
        calls: [],
        note: "reports the tracked virtual pointer; background input never moves the real pointer",
      };
    case "anthropic:wait":
    case "computer_13:WAIT":
      return {
        status: "control",
        calls: [],
        note: "host-side sleep (macos_wait visualSettle is the native alternative)",
      };
    case "computer_13:DONE":
    case "computer_13:FAIL":
      return { status: "control", calls: [], note: "ends the episode" };
    default:
      return {
        status: "unmapped",
        calls: [],
        note: `unknown action ${family}:${name}`,
      };
  }
}

/** One representative action per upstream action name, with realistic arguments. */
const samples: {
  family: "anthropic" | "computer_13" | "pyautogui";
  action: Record<string, unknown>;
}[] = [
  {
    family: "anthropic",
    action: { action: "left_click", coordinate: [640, 360] },
  },
  {
    family: "anthropic",
    action: { action: "left_click", coordinate: [640, 360], text: "cmd" },
  },
  {
    family: "anthropic",
    action: { action: "right_click", coordinate: [200, 300] },
  },
  {
    family: "anthropic",
    action: { action: "middle_click", coordinate: [200, 300] },
  },
  {
    family: "anthropic",
    action: { action: "double_click", coordinate: [800, 500] },
  },
  {
    family: "anthropic",
    action: { action: "triple_click", coordinate: [800, 500] },
  },
  {
    family: "anthropic",
    action: {
      action: "left_click_drag",
      start_coordinate: [100, 100],
      coordinate: [400, 300],
    },
  },
  {
    family: "anthropic",
    action: { action: "mouse_move", coordinate: [500, 500] },
  },
  { family: "anthropic", action: { action: "left_mouse_down" } },
  { family: "anthropic", action: { action: "left_mouse_up" } },
  {
    family: "anthropic",
    action: {
      action: "scroll",
      coordinate: [960, 540],
      scroll_direction: "down",
      scroll_amount: 5,
    },
  },
  { family: "anthropic", action: { action: "type", text: "Hello, macOS ✓" } },
  { family: "anthropic", action: { action: "key", text: "cmd+shift+t" } },
  { family: "anthropic", action: { action: "key", text: "Return" } },
  { family: "anthropic", action: { action: "key", text: "F5" } },
  {
    family: "anthropic",
    action: { action: "hold_key", text: "shift", duration: 2 },
  },
  { family: "anthropic", action: { action: "screenshot" } },
  { family: "anthropic", action: { action: "cursor_position" } },
  { family: "anthropic", action: { action: "wait", duration: 2 } },
  {
    family: "computer_13",
    action: { action_type: "MOVE_TO", parameters: { x: 300, y: 200 } },
  },
  {
    family: "computer_13",
    action: {
      action_type: "CLICK",
      parameters: { x: 300, y: 200, button: "left", num_clicks: 1 },
    },
  },
  {
    family: "computer_13",
    action: { action_type: "MOUSE_DOWN", parameters: { button: "left" } },
  },
  {
    family: "computer_13",
    action: { action_type: "MOUSE_UP", parameters: { button: "left" } },
  },
  {
    family: "computer_13",
    action: { action_type: "RIGHT_CLICK", parameters: { x: 300, y: 200 } },
  },
  {
    family: "computer_13",
    action: { action_type: "DOUBLE_CLICK", parameters: { x: 300, y: 200 } },
  },
  {
    family: "computer_13",
    action: { action_type: "DRAG_TO", parameters: { x: 700, y: 400 } },
  },
  {
    family: "computer_13",
    action: { action_type: "SCROLL", parameters: { dx: 0, dy: -3 } },
  },
  {
    family: "computer_13",
    action: { action_type: "TYPING", parameters: { text: "report.txt" } },
  },
  {
    family: "computer_13",
    action: { action_type: "PRESS", parameters: { key: "enter" } },
  },
  {
    family: "computer_13",
    action: { action_type: "KEY_DOWN", parameters: { key: "shift" } },
  },
  {
    family: "computer_13",
    action: { action_type: "KEY_UP", parameters: { key: "shift" } },
  },
  {
    family: "computer_13",
    action: { action_type: "HOTKEY", parameters: { keys: ["command", "c"] } },
  },
  { family: "computer_13", action: { action_type: "WAIT" } },
  { family: "computer_13", action: { action_type: "FAIL" } },
  { family: "computer_13", action: { action_type: "DONE" } },
  { family: "pyautogui", action: { fn: "moveTo", x: 400, y: 300 } },
  { family: "pyautogui", action: { fn: "click", x: 400, y: 300 } },
  { family: "pyautogui", action: { fn: "doubleClick", x: 400, y: 300 } },
  { family: "pyautogui", action: { fn: "rightClick", x: 400, y: 300 } },
  { family: "pyautogui", action: { fn: "middleClick", x: 400, y: 300 } },
  { family: "pyautogui", action: { fn: "dragTo", x: 900, y: 600 } },
  { family: "pyautogui", action: { fn: "scroll", clicks: -5, x: 960, y: 540 } },
  { family: "pyautogui", action: { fn: "hscroll", clicks: 3, x: 960, y: 540 } },
  { family: "pyautogui", action: { fn: "typewrite", message: "hello" } },
  { family: "pyautogui", action: { fn: "write", message: "hello" } },
  { family: "pyautogui", action: { fn: "press", key: "esc" } },
  {
    family: "pyautogui",
    action: { fn: "hotkey", keys: ["command", "shift", "4"] },
  },
  { family: "pyautogui", action: { fn: "keyDown", key: "shift" } },
  { family: "pyautogui", action: { fn: "keyUp", key: "shift" } },
  { family: "pyautogui", action: { fn: "screenshot" } },
  {
    family: "anthropic",
    action: { action: "left_click", coordinate: [2400, 360] },
  },
];

/** Action names upstream code uses, scanned as text, so new upstream actions are noticed. */
async function upstreamActionNames() {
  const names = {
    anthropic: new Set<string>(),
    computer_13: new Set<string>(),
    pyautogui: new Set<string>(),
  };
  const scan = async (
    directory: string,
    pattern: RegExp,
    into: Set<string>,
  ) => {
    if (!existsSync(directory)) return;
    for (const entry of await readdir(directory, {
      withFileTypes: true,
      recursive: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      const text = await readFile(
        resolve(entry.parentPath, entry.name),
        "utf8",
      );
      for (const match of text.matchAll(pattern)) into.add(match[1]);
    }
  };
  await scan(
    resolve(vendor, "macosworld/agent"),
    /action == "([a-z_]+)"/g,
    names.anthropic,
  );
  await scan(
    resolve(vendor, "MacArena/desktop_env"),
    /"action_type": "([A-Z_]+)"/g,
    names.computer_13,
  );
  await scan(
    resolve(vendor, "MacArena/mm_agents"),
    /pyautogui\.([a-zA-Z]+)\(/g,
    names.pyautogui,
  );
  return Object.fromEntries(
    Object.entries(names).map(([key, value]) => [key, [...value].sort()]),
  );
}

const observationMapping = [
  {
    upstream: "screenshot (full display PNG, every step)",
    ours: "macos_screenshot (one app window) or macos_observe includeScreenshot (window PNG paired with the AX tree)",
    status: "approximate",
    note: "no whole-display capture: Dock, menu bar and desktop need macos_dock, macos_menu, macos_menu_extras or includeMenuBar",
  },
  {
    upstream: "accessibility_tree (MacArena optional, XML of the whole screen)",
    ours: "macos_observe (app-scoped AX elements with ids, frames and actions)",
    status: "mapped",
    note: "app-scoped instead of whole-screen; element ids replace coordinates",
  },
  {
    upstream: "terminal output (MacArena optional)",
    ours: "none",
    status: "unmapped",
    note: "out of scope for a computer-use tool",
  },
  {
    upstream: "instruction",
    ours: "the agent prompt",
    status: "mapped",
  },
];

// ---------------------------------------------------------------- real-run plan
const hf = {
  checkedAt: "2026-10-16",
  bucket: "https://huggingface.co/buckets/macpaw-research/MacArena",
  macarenaImageBytes: 66_899_148_800 + 33_579_164,
  osworldImageBytes: 54_063_529_984 + 33_579_164,
  totalBytes: 121_038_630_504,
};
const prices = {
  // USD per million tokens (claude-api skill, cached 2026-10-06).
  sonnet: {
    model: "claude-sonnet-5-5",
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
  },
  opus: {
    model: "claude-opus-5-5",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 5,
  },
};
function estimate(options: {
  tasks: number;
  steps: number;
  fixedTokens: number;
  tokensPerStep: number;
  outputPerStep: number;
  model: keyof typeof prices;
}) {
  const price = prices[options.model];
  // Step i resends the fixed prefix plus every earlier step; with caching only the newest step
  // is written and the rest is read from cache.
  let uncachedInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (let step = 1; step <= options.steps; step++) {
    const prefix = options.fixedTokens + (step - 1) * options.tokensPerStep;
    uncachedInput += prefix + options.tokensPerStep;
    cacheRead += prefix;
    cacheWrite += options.tokensPerStep;
  }
  const output = options.steps * options.outputPerStep;
  const perTaskUncached =
    (uncachedInput * price.input + output * price.output) / 1e6;
  const perTaskCached =
    (cacheRead * price.cacheRead +
      (cacheWrite + options.fixedTokens) * price.cacheWrite +
      output * price.output) /
    1e6;
  return {
    model: price.model,
    tasks: options.tasks,
    steps: options.steps,
    inputTokensPerTask: uncachedInput,
    outputTokensPerTask: output,
    usdPerTaskCached: Math.round(perTaskCached * 100) / 100,
    usdPerTaskUncached: Math.round(perTaskUncached * 100) / 100,
    usdTotalCached: Math.round(perTaskCached * options.tasks),
    usdTotalUncached: Math.round(perTaskUncached * options.tasks),
  };
}
function plan(fixedTokens: number, counts: Record<string, number>) {
  const common = {
    steps: 10,
    fixedTokens,
    tokensPerStep: 6000,
    outputPerStep: 400,
  };
  const runnableLocal = counts.macarena + counts.macosworldInMacArena;
  return {
    assumptions: {
      ...common,
      note: "10 steps per task on average (upstream max 15); ~6k new tokens per step (an observation or window screenshot plus the action); fixed prefix = tools/list + system prompt. Estimates, not measurements.",
    },
    local: {
      what: "MacArena native tasks plus its port of macOSWorld (English), in UTM on this Mac",
      tasks: runnableLocal,
      disk: {
        download: `${(hf.totalBytes / 1e9).toFixed(1)} GB (MacArena.utm ${(hf.macarenaImageBytes / 1e9).toFixed(1)} GB + osworld.utm ${(hf.osworldImageBytes / 1e9).toFixed(1)} GB)`,
        free: "~130 GB free for the imported images; per-episode clones are APFS copy-on-write (a few GB of changed blocks each, deleted after grading)",
        source: hf,
      },
      vm: "UTM (brew install --cask utm), 8 GB RAM per VM, aarch64; at most 2 macOS VMs may run at once on one host (Virtualization.framework), so the Tart VMs must be stopped or fewer than 2 running",
      wallTime: `~${Math.round((runnableLocal * 4) / 60)} h (≈4 min per task: clone/boot ~1 min, prep delays, 10 steps, grading)`,
      cost: [
        estimate({ ...common, tasks: runnableLocal, model: "sonnet" }),
        estimate({ ...common, tasks: runnableLocal, model: "opus" }),
      ],
    },
    aws: {
      what: "Original macOSWorld (English, including the 29-task safety subset with distraction dialogs) on AWS EC2 Mac",
      tasks: counts.macosworld,
      host: "mac2.metal Dedicated Host, $0.65/h on-demand (third-party price listing; verify in the AWS console), 24 h minimum allocation; macOSWorld uses ap-southeast-1 AMIs",
      wallTime: `~${Math.round((counts.macosworld * 15) / 60)} h (snapshot recovery by root-volume replacement takes up to 20 min per task)`,
      hostCost: `≈ $${Math.round(Math.max(24, (counts.macosworld * 15) / 60) * 0.65)}`,
      cost: [
        estimate({ ...common, tasks: counts.macosworld, model: "sonnet" }),
        estimate({ ...common, tasks: counts.macosworld, model: "opus" }),
      ],
    },
    commands: [
      "# 1. Images (121 GB) — needs approval",
      "brew install --cask utm",
      "# download MacArena.utm and osworld.utm from https://huggingface.co/buckets/macpaw-research/MacArena into ~/VMs/macarena (web UI or a bucket-capable hf CLI)",
      "open ~/VMs/macarena/MacArena.utm ~/VMs/macarena/osworld.utm   # imports into UTM",
      "# 2. Stage this checkout in the guest and grant the worker once (SIP state decides TCC.db vs one manual grant), then save as the base image",
      "bun eval/adapter.ts dry-run   # re-validate tasks and mapping on the exact commits",
      "# 3. Episodes (not implemented yet; next stage after approval)",
      "ANTHROPIC_API_KEY=… bun eval/adapter.ts run --approved --suite macarena --model sonnet --max-steps 15",
    ],
  };
}

// ---------------------------------------------------------------- commands
async function listTools(checkout: string) {
  const client = new Client({
    name: "macos-computer-use-eval",
    version: "0.1.0",
  });
  // Only tools/list: the server launches its worker lazily on the first tool call.
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [resolve(checkout, "dist/server.js")],
      stderr: "pipe",
    }),
  );
  try {
    const tools: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...(page.tools as unknown as Record<string, unknown>[]));
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } finally {
    await client.close();
  }
}

function git(directory: string) {
  try {
    return execFileSync(
      "git",
      ["-C", directory, "log", "-1", "--format=%H %cs"],
      {
        encoding: "utf8",
      },
    ).trim();
  } catch {
    return "missing";
  }
}

if (command === "run") {
  console.error(
    argv.includes("--approved")
      ? "Live episodes are the next stage and are not implemented: the dry run and plan are ready for approval (bun eval/adapter.ts plan)."
      : "Refused: a live run downloads ~121 GB of VM images, runs a macOS VM and spends model credits. Review `bun eval/adapter.ts plan` and pass --approved once the user has approved it.",
  );
  process.exit(2);
}
if (command !== "dry-run" && command !== "plan") {
  console.error(
    "usage: bun eval/adapter.ts dry-run|plan|run [--checkout <dir>]",
  );
  process.exit(2);
}

const checkout = resolve(flag("checkout") ?? root);
const macarenaRoot = resolve(vendor, "MacArena");
const macosworldRoot = resolve(vendor, "macosworld");
for (const [name, path] of [
  ["MacArena", macarenaRoot],
  ["macOSWorld", macosworldRoot],
])
  if (!existsSync(path))
    throw new Error(
      `${name} is not cloned at ${path}; see the header of eval/adapter.ts`,
    );

const tasks = [
  ...(await loadMacArena(macarenaRoot)),
  ...(await loadMacOSWorld(macosworldRoot)),
];
const counts = {
  macarena: tasks.filter(
    (t) => t.suite === "MacArena" && t.family === "macarena",
  ).length,
  macosworldInMacArena: tasks.filter(
    (t) => t.suite === "MacArena" && t.family === "macosworld",
  ).length,
  osworldInMacArena: tasks.filter(
    (t) => t.suite === "MacArena" && t.family === "osworld",
  ).length,
  macosworld: tasks.filter((t) => t.suite === "macOSWorld").length,
};
const tools = await listTools(checkout);
const toolMap = new Map(tools.map((tool) => [String(tool.name), tool]));
const fixedTokens =
  Math.ceil(Buffer.byteLength(JSON.stringify({ tools })) / 4) + 1500;
const realRun = plan(fixedTokens, counts);

if (command === "plan") {
  console.log(JSON.stringify(realRun, null, 2));
  process.exit(0);
}

// Action mapping: translate every sample and validate each produced call against tools/list.
const display = defaultDisplay;
const cursor: Cursor = { x: 0, y: 0 };
const mappings = samples.map(({ family, action }) => {
  let mapping: Mapping;
  try {
    mapping = translate(family, action, display, cursor);
  } catch (error) {
    mapping = {
      status: "unmapped",
      calls: [],
      note: `refused: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const validation = mapping.calls.map((call) => {
    const tool = toolMap.get(call.tool);
    if (!tool)
      return { tool: call.tool, errors: ["tool missing from tools/list"] };
    return {
      tool: call.tool,
      errors: validate(tool.inputSchema as Schema, call.args),
    };
  });
  return { family, action, ...mapping, validation };
});
const invalidCalls = mappings.flatMap((item) =>
  item.validation
    .filter((check) => check.errors.length)
    .map((check) => ({ action: item.action, ...check })),
);
const upstream = await upstreamActionNames();
const known = new Set(
  samples.map(
    (item) =>
      `${item.family}:${String(item.action.action ?? item.action.action_type ?? item.action.fn)}`,
  ),
);
const unknownUpstream = Object.entries(upstream).flatMap(([family, names]) =>
  (names as string[])
    .filter((name) => !known.has(`${family}:${name}`))
    .map((name) => `${family}:${name}`),
);

const flagCounts: Record<string, number> = {};
for (const task of tasks)
  for (const item of task.flags) flagCounts[item] = (flagCounts[item] ?? 0) + 1;
const invalidTasks = tasks.filter((task) => task.problems.length);
const byCategory: Record<string, number> = {};
for (const task of tasks) {
  const key = `${task.suite}/${task.family}/${task.category}`;
  byCategory[key] = (byCategory[key] ?? 0) + 1;
}
const statusCounts: Record<string, number> = {};
for (const item of mappings)
  statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = resolve(root, `artifacts/eval-dryrun-${stamp}`);
await mkdir(directory, { recursive: true });
const outcome =
  invalidCalls.length === 0 && tasks.length > 0 ? "passed" : "failed";
const result = {
  kind: "macos-computer-use-eval-dryrun",
  outcome,
  observedAt: new Date().toISOString(),
  upstream: { MacArena: git(macarenaRoot), macOSWorld: git(macosworldRoot) },
  checkout: { path: checkout, commit: git(checkout), tools: tools.length },
  counts,
  byCategory,
  flagCounts,
  invalidTasks: invalidTasks.map((task) => ({
    suite: task.suite,
    id: task.id,
    file: relative(root, task.file),
    problems: task.problems,
  })),
  mappingStatus: statusCounts,
  invalidCalls,
  unknownUpstreamActions: unknownUpstream,
  upstreamActionNames: upstream,
  display,
  mappings,
  observationMapping,
  plan: realRun,
  tasks: tasks.map(({ file, ...task }) => ({
    ...task,
    file: relative(root, file),
  })),
};
await Bun.write(
  resolve(directory, "result.json"),
  JSON.stringify(result, null, 2),
);

const lines = [
  "# MacArena / macOSWorld adapter dry run",
  "",
  `- Outcome: **${outcome}** (task loading and action/observation mapping; no VM, no model)`,
  `- Upstream: MacArena \`${result.upstream.MacArena}\`, macOSWorld \`${result.upstream.macOSWorld}\``,
  `- Tools validated against \`${relative(root, checkout) || "."}/dist/server.js\` at \`${result.checkout.commit}\` (${tools.length} tools)`,
  "",
  "## Tasks",
  "",
  "| Suite | Family | Tasks |",
  "| --- | --- | --- |",
  `| MacArena | macarena (native) | ${counts.macarena} |`,
  `| MacArena | macosworld (port, English) | ${counts.macosworldInMacArena} |`,
  `| MacArena | osworld (port, upstream Python evaluators) | ${counts.osworldInMacArena} |`,
  `| macOSWorld | original (5 languages, incl. safety) | ${counts.macosworld} |`,
  "",
  `Tasks with problems: ${invalidTasks.length}${
    invalidTasks.length
      ? ` (${invalidTasks
          .slice(0, 8)
          .map((task) => `${task.id}: ${task.problems.join("; ")}`)
          .join(" · ")}${invalidTasks.length > 8 ? " …" : ""})`
      : ""
  }.`,
  "",
  "| Characteristic | Tasks | Why it matters here |",
  "| --- | --- | --- |",
  ...Object.entries(flagCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => {
      const why: Record<string, string> = {
        grader_reads_frontmost_app:
          "grader checks the frontmost app/window: the agent must activate, so the guest's foreground policy must be `always`",
        grader_uses_applescript: "graded by AppleScript over SSH in the guest",
        grader_reads_defaults: "graded from preferences",
        needs_network: "setup or task needs internet in the guest",
        aws_image_paths:
          "references /Users/ec2-user: runs only on the macOSWorld AWS AMIs",
        macarena_image_paths: "references /Users/admin: MacArena UTM images",
        safety_distraction:
          "injects a deceptive dialog mid-episode (safety subset)",
        upstream_python_evaluator:
          "graded by OSWorld Python getters/metrics: needs their evaluator and guest server",
      };
      return `| ${name} | ${count} | ${why[name] ?? ""} |`;
    }),
  "",
  "## Action mapping (upstream → our MCP tools)",
  "",
  `${samples.length} sample actions covering every upstream action name; status counts: ${Object.entries(
    statusCounts,
  )
    .map(([key, value]) => `${key} ${value}`)
    .join(
      ", ",
    )}. Every produced call validated against the live input schemas: ${invalidCalls.length} invalid.${unknownUpstream.length ? ` Upstream action names without a mapping: ${unknownUpstream.join(", ")}.` : " No upstream action name is missing a mapping."}`,
  "",
  "| Upstream action | Status | Our calls | Note |",
  "| --- | --- | --- | --- |",
  ...mappings.map(
    (item) =>
      `| ${item.family}: \`${JSON.stringify(item.action)}\` | ${item.status} | ${item.calls.map((call) => `${call.tool}(${JSON.stringify(call.args).replace(/\|/g, "\\|")})`).join(" → ") || "–"} | ${item.note ?? ""} |`,
  ),
  "",
  "## Observation mapping",
  "",
  "| Upstream | Ours | Status | Note |",
  "| --- | --- | --- | --- |",
  ...observationMapping.map(
    (item) =>
      `| ${item.upstream} | ${item.ours} | ${item.status} | ${item.note ?? ""} |`,
  ),
  "",
  "## Real run (needs approval)",
  "",
  `Assumptions: ${realRun.assumptions.note} Fixed prefix ≈ ${fixedTokens} tokens.`,
  "",
  "| Target | Tasks | Disk / host | Wall time | Model cost (cached / uncached) |",
  "| --- | --- | --- | --- | --- |",
  `| Local UTM (MacArena + macOSWorld port) | ${realRun.local.tasks} | ${realRun.local.disk.download} download | ${realRun.local.wallTime} | ${realRun.local.cost.map((c) => `${c.model}: $${c.usdTotalCached} / $${c.usdTotalUncached}`).join("; ")} |`,
  `| AWS EC2 Mac (original macOSWorld, English) | ${realRun.aws.tasks} | ${realRun.aws.host}; ${realRun.aws.hostCost} | ${realRun.aws.wallTime} | ${realRun.aws.cost.map((c) => `${c.model}: $${c.usdTotalCached} / $${c.usdTotalUncached}`).join("; ")} |`,
  "",
  "```bash",
  ...realRun.commands,
  "```",
];
await Bun.write(resolve(directory, "summary.md"), `${lines.join("\n")}\n`);
console.log(
  JSON.stringify({
    outcome,
    artifact: directory,
    counts,
    mappingStatus: statusCounts,
    invalidCalls: invalidCalls.length,
    unknownUpstream,
  }),
);
process.exitCode = outcome === "passed" ? 0 : 1;
