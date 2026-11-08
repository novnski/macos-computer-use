import { Refusal } from "./rust-browser-policy";
import { serviceFields } from "./rust-browser-services";
export function validateRustBrowserParams(
  params: Record<string, unknown>,
): string {
  const operation = params.operation;
  if (typeof operation !== "string") throw new Refusal("invalid_input");
  const fields: Record<string, string[]> = {
    action_poll: ["jobId"],
    binding: [
      "action",
      "name",
      "id",
      "contextId",
      "sequence",
      "value",
      "error",
      "frame",
    ],
    browser_surface: ["kind", "width", "height", "reset", "visible"],
    locator: [
      "plan",
      "expected",
      "method",
      "args",
      "frame",
      "ref",
      "options",
      "focused",
      "backendNodeId",
      "loaderId",
      "point",
      "action",
    ],
    evaluate: [
      "source",
      "arg",
      "plan",
      "all",
      "frame",
      "asHandle",
      "handleId",
      "jobId",
      "handles",
      "kind",
      "value",
      "backendNodeId",
      "loaderId",
      "method",
    ],
    input: [
      "kind",
      "reading",
      "ref",
      "x",
      "y",
      "deltaX",
      "deltaY",
      "path",
      "keys",
      "button",
      "clickCount",
      "delay",
      "key",
      "text",
      "frame",
    ],
    events: ["enable", "afterSequence", "limit", "methods", "timeoutMs"],
    route: [
      "action",
      "requestId",
      "url",
      "method",
      "postData",
      "headers",
      "status",
      "body",
      "errorReason",
    ],
    cdp: ["method", "params", "origin"],
    frame_tree: ["frame"],
    ...serviceFields,
    user_tabs: [],
    sensitive_site: [],
    list_tabs: ["limit", "offset"],
    name_session: ["name"],
    new_tab: ["url", "visible", "sessionName"],
    info: [],
    mark: ["mode"],
    close: [],
    goto: ["url", "frame", "initial"],
    reload: [],
    back: [],
    forward: [],
    dialog: [],
    resolve_dialog: ["id", "accept", "text"],
    logs: ["filter", "levels", "limit"],
    screenshot: ["fullPage", "clip", "locator", "frame", "ref"],
    snapshot: ["limit", "frame", "headings"],
    query: ["selector", "plan", "limit", "frame", "actionability"],
    click: ["ref", "expected", "frame"],
    fill: ["ref", "text", "expected", "frame"],
    type: ["ref", "text", "expected", "frame"],
    select: ["ref", "text", "expected", "frame"],
    check: ["ref", "expected", "frame"],
    uncheck: ["ref", "expected", "frame"],
    scroll: ["ref", "expected", "frame"],
    keypress: ["ref", "key", "expected", "frame"],
    download: ["ref", "timeoutMs", "expected", "frame"],
    clipboard_read: [],
    clipboard_write: ["text"],
    history: ["queries", "from", "to", "limit"],
  };
  if (!(operation in fields)) throw new Refusal("unsupported_api");
  for (const key of Object.keys(params))
    if (
      !["operation", "policy", "tabId", "defer", ...fields[operation]].includes(
        key,
      )
    )
      throw new Refusal("unsupported_option");
  if (
    (operation === "snapshot" || operation === "query") &&
    params.limit !== undefined &&
    (!Number.isInteger(params.limit) ||
      Number(params.limit) < 1 ||
      Number(params.limit) > 1000)
  )
    throw new Refusal("invalid_input");
  if (operation === "query" && params.plan === undefined) {
    const selector = params.selector as Record<string, unknown> | undefined;
    if (
      !selector ||
      typeof selector.value !== "string" ||
      selector.value.length > 2000 ||
      !["css", "role", "label", "placeholder", "testId", "text"].includes(
        String(selector.kind),
      ) ||
      (selector.name !== undefined && typeof selector.name !== "string") ||
      (selector.exact !== undefined && typeof selector.exact !== "boolean") ||
      Object.keys(selector).some(
        (key) => !["kind", "value", "name", "exact"].includes(key),
      )
    )
      throw new Refusal("invalid_input");
  }
  if (params.defer !== undefined && typeof params.defer !== "boolean")
    throw new Refusal("invalid_input");
  if (
    params.reading !== undefined &&
    (operation !== "input" ||
      params.kind !== "wheel" ||
      params.reading !== true)
  )
    throw new Refusal("invalid_input");
  return operation;
}
