import type { Case, Element, Observation } from "./chromium-input.js";
export async function phase4(suiteContext: {
  call: typeof import("./chromium-input.js").call;
}) {
  const { call } = suiteContext;

  async function perform(c: Case, observation: Observation, element: Element) {
    const center = {
      x: (element.bounds?.x ?? 0) + (element.bounds?.width ?? 0) / 2,
      y: (element.bounds?.y ?? 0) + (element.bounds?.height ?? 0) / 2,
    };
    const routeArgs =
      c.route === "ax"
        ? {}
        : {
            ...(c.route === "auto" ? {} : { pointerRoute: c.route }),
            backgroundModifier: c.modifier,
          };
    const base = {
      observationId: observation.observationId,
      ...(c.foregroundLease ? { foreground: "lease", key: "cmd" } : routeArgs),
    };
    const clickTarget =
      c.target === "element" ? { elementId: element.elementId } : center;
    switch (c.action) {
      case "ax_press":
        return call("macos_click", {
          observationId: observation.observationId,
          elementId: element.elementId,
        });
      case "ax_show_menu":
        return call("macos_secondary_action", {
          observationId: observation.observationId,
          elementId: element.elementId,
          action: "AXShowMenu",
        });
      case "scroll":
        return call("macos_scroll", {
          observationId: observation.observationId,
          ...center,
          direction: "down",
          amount: 300,
        });
      case "right_click":
        return call("macos_click", { ...base, ...center, button: "right" });
      case "double_click":
        return call("macos_click", { ...base, ...center, count: 2 });
      default:
        return call("macos_click", { ...base, ...clickTarget });
    }
  }
  /** Windows in front of the target before the action that are behind it afterwards. */
  const overtaken = (before: number[], after: number[], windowId: number) => {
    const ahead = before.slice(0, Math.max(before.indexOf(windowId), 0));
    const mine = after.indexOf(windowId);
    if (before.indexOf(windowId) < 0 || mine < 0) return "unknown";
    return ahead.filter((id) => {
      const index = after.indexOf(id);
      return index >= 0 && index > mine;
    });
  };
  return { perform, overtaken };
}
