export type Rect = { x: number; y: number; width: number; height: number };
export type WindowBounds = {
  X: number;
  Y: number;
  Width: number;
  Height: number;
};
export type FixtureState = {
  pid: number;
  frontmost: boolean;
  keyWindow: boolean;
  visible: boolean;
  activations: number;
  frame: Rect;
  selection: number[];
  presses: { command: boolean }[];
  links: { command: boolean; meaning: string }[];
  mouse: { type: number; command: boolean; clickCount: number }[];
  scroll: { x: number; y: number };
  wheel: { deltaX: number; deltaY: number; inverted: boolean }[];
  windowNumber: number;
  screens: Rect[];
  zOrder: number[];
  windowOrderProbe?: {
    token: string;
    windows: { id: number; pid: number; bounds: WindowBounds }[];
  };
  pointer: { x: number; y: number };
};
export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export const page = `<!doctype html><html><head><meta charset="utf-8"><title>Chromium Input Fixture</title>
<style>body{font:18px system-ui;margin:18px}button,a,input{font-size:20px}#list{padding:0;width:260px}#list li{list-style:none;padding:8px;border:1px solid #bbb;margin:2px}#list li.sel{background:#2a6df4;color:#fff}.box{display:inline-block;width:220px;height:56px;border:1px dashed #555;margin:6px;padding:6px}#scroller{height:120px;width:320px;overflow:auto;border:1px solid #999}</style></head>
<body><h3>Chromium input fixture</h3>
<p><button id="btn" aria-label="Probe button">Probe button</button> &nbsp; <a id="link" href="#linked" aria-label="Probe link">Probe link</a> &nbsp; <input id="text" aria-label="Probe input"></p>
<ul id="list" role="listbox" aria-label="Probe list" aria-multiselectable="true"><li id="o1" role="option" aria-label="Option 1">Option 1</li><li id="o2" role="option" aria-label="Option 2">Option 2</li><li id="o3" role="option" aria-label="Option 3">Option 3</li><li id="o4" role="option" aria-label="Option 4">Option 4</li></ul>
<div id="ctx" class="box" role="button" tabindex="0" aria-label="Context target">Context target</div><div id="dbl" class="box" role="button" tabindex="0" aria-label="Double target">Double target</div>
<div id="scroller" role="region" tabindex="0" aria-label="Probe scroller"><div style="height:3000px;width:1200px">Scroll content</div></div>
<script>
const log = [];
const owner = (el) => { for (let n = el; n; n = n.parentElement) if (n.id) return n.id; return ""; };
function rec(e) {
  log.push({ type: e.type, id: owner(e.target), button: e.button, buttons: e.buttons, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, detail: e.detail, deltaX: e.deltaX, deltaY: e.deltaY, x: Math.round(e.clientX), y: Math.round(e.clientY), trusted: e.isTrusted, active: navigator.userActivation.isActive, focus: document.hasFocus(), vis: document.visibilityState, t: Math.round(performance.now()) });
  if (log.length > 300) log.shift();
}
for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu", "wheel"]) addEventListener(type, rec, true);
// Never let a synthetic right-click open a native context menu (a modal tracking loop).
addEventListener("contextmenu", (e) => e.preventDefault());
let selection = ["o1"];
function paint() { for (const li of document.querySelectorAll("#list li")) { const on = selection.includes(li.id); li.classList.toggle("sel", on); li.setAttribute("aria-selected", String(on)); } }
document.getElementById("list").addEventListener("click", (e) => {
  const li = e.target.closest("li"); if (!li) return;
  if (e.metaKey || e.ctrlKey) selection = selection.includes(li.id) ? selection.filter((x) => x !== li.id) : [...selection, li.id];
  else selection = [li.id];
  paint();
});
const scroller = document.getElementById("scroller");
window.__state = () => ({ log: log.slice(), selection: selection.slice(), hash: location.hash, href: location.href, active: document.activeElement ? document.activeElement.id : "", scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft, vis: document.visibilityState, focus: document.hasFocus() });
window.__reset = () => { log.length = 0; selection = ["o1"]; paint(); if (location.hash) location.hash = ""; scroller.scrollTop = 0; scroller.scrollLeft = 0; if (document.activeElement) document.activeElement.blur(); return true; };
paint();
</script></body></html>`;
export type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: Rect;
  focused?: boolean;
  identifier?: string;
};
export type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    onScreen?: boolean;
    bounds: WindowBounds;
  }[];
};
export async function eventually<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  ms = 8000,
): Promise<T | undefined> {
  const end = Date.now() + ms;
  let value: T | undefined;
  do {
    value = await read().catch(() => undefined);
    if (value !== undefined && ok(value)) return value;
    await Bun.sleep(100);
  } while (Date.now() < end);
  return undefined;
}
export type AppType = "chromium" | "appkit";
export type Placement = "foreground" | "background" | "occluded";
export type Route = "ax" | "auto" | "pid" | "skylight" | "skylight_primer";
export type Modifier = "auto" | "command" | "none";
export type Action =
  | "button_click"
  | "link_click"
  | "list_select"
  | "input_focus"
  | "right_click"
  | "double_click"
  | "scroll"
  | "ax_press"
  | "ax_show_menu";
export type Case = {
  app: AppType;
  placement: Placement;
  route: Route;
  modifier: Modifier;
  action: Action;
  asserted: boolean;
  skip?: string;
  expectedRefusal?: "chromium_command_click_requires_foreground";
  foregroundLease?: boolean;
  target?: "element";
};
export function chromiumCommandLinkCases(
  placement: Exclude<Placement, "occluded">,
  skip?: string,
): Omit<Case, "asserted">[] {
  const request = {
    app: "chromium",
    placement,
    route: "auto",
    modifier: "command",
    action: "link_click",
    skip,
  } as const;
  if (placement === "foreground")
    return [{ ...request, foregroundLease: true }];
  return ([undefined, "element"] as const).map((target) => ({
    ...request,
    target,
    expectedRefusal: "chromium_command_click_requires_foreground",
  }));
}
export const key = (
  c: Pick<
    Case,
    "app" | "placement" | "route" | "modifier" | "action" | "target"
  >,
) =>
  `${c.app}/${c.placement}/${c.route}/${c.modifier}/${c.action}${c.target ? `/${c.target}` : ""}`;
export const measurementSkip =
  "measurement row (app in front, not asserted); MACOS_COMPUTER_USE_E2E_ROUTE_MATRIX=1 runs it";
