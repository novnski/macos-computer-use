export type Display = {
  pixelWidth: number;
  pixelHeight: number;
  scale: number;
};
export const defaultDisplay: Display = {
  pixelWidth: 1920,
  pixelHeight: 1080,
  scale: 1,
};
export function toPoints(display: Display, [x, y]: number[]) {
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
export const keyNames: Record<string, string> = {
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
export function translateKey(chord: string): string {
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

export type Call = { tool: string; args: Record<string, unknown> };
export type Mapping = {
  status: "mapped" | "approximate" | "control" | "unmapped";
  calls: Call[];
  note?: string;
};
export const placeholderObservation = "00000000-0000-4000-8000-000000000000";
export const placeholderApp = "com.apple.finder";
/**
 * Coordinate input is app-scoped here: the runner resolves the window under the point from
 * macos_layout, observes that app and acts with the fresh observation.
 */
export function pointed(tool: string, args: Record<string, unknown>): Call[] {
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
export type Cursor = { x: number; y: number };
/** Maps one upstream action. `cursor` tracks the virtual pointer for coordinate-less actions. */
export function translate(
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
export const samples: {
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
