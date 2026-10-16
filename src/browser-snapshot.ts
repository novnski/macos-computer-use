import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

/** Raw CDP command on the tab's top session. */
export type Send = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type AXValue = { type?: string; value?: unknown };
type AXSource = {
  type?: string;
  attribute?: string;
  value?: AXValue;
  superseded?: boolean;
  nativeSource?: string;
};
type AXNode = {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue & { sources?: AXSource[] };
  description?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
};
type Frame = { id: string; loaderId: string; url: string; parentId?: string };
type FrameTree = { frame: Frame; childFrames?: FrameTree[] };

export type Element = {
  ref: string;
  role: string;
  name: string;
  value?: string;
  placeholder?: string;
  description?: string;
  states: string[];
  secure: boolean;
  url?: string;
  heading: string;
  nearby: string;
  frame?: string;
};
type Line = {
  kind: "heading" | "frame" | "element";
  text: string;
  ref?: string;
};
type Entry = {
  backendNodeId: number;
  frameId: string;
  loaderId: string;
  role: string;
  name: string;
};

// Roles whose element is an action target by itself. Closed-select options (MenuListOption) are
// left out: a country picker would add hundreds of lines and its value is on the combobox.
const interactive = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "PopUpButton",
  "ToggleButton",
  "DisclosureTriangle",
  "ColorWell",
  "Date",
  "DateTime",
  "InputTime",
  "scrollbar",
]);
// Ancestors whose text describes the controls inside them (a product card, a table row).
const containers = new Set([
  "article",
  "listitem",
  "row",
  "group",
  "form",
  "region",
  "dialog",
  "alertdialog",
  "navigation",
  "search",
  "section",
  "figure",
  "gridcell",
  "cell",
  "tabpanel",
  "complementary",
  "banner",
  "contentinfo",
  "main",
]);
// Only text leaves carry their text as a name; paragraphs and labels are read through their children.
const textRoles = new Set(["StaticText"]);
const maxNodes = 5000;
const maxElements = 1500;
const clip = (value: string, length = 120) =>
  value.length > length ? `${value.slice(0, length - 1)}…` : value;
const clean = (value: unknown) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

/** Where snapshots, traces and recordings are saved (same root as media exports and downloads). */
export function artifactDirectory(kind: string) {
  return process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR
    ? resolve(process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR, kind)
    : resolve("artifacts", kind);
}

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

/**
 * Compact, ref-based interactive snapshots of one tab and the ref registry that tab actions
 * resolve against. A ref names one DOM node in one document: it keeps its name while the node
 * lives, is never reused, and refuses to resolve once the document or the node changed.
 */
export class TabRefs {
  private next = 1;
  private readonly byNode = new Map<string, string>();
  private readonly byRef = new Map<string, Entry>();
  private previous?: { document: string; lines: Map<string, string> };

  constructor(private readonly tabId: string) {}

  /** Reads every reachable frame's AX tree and returns elements in document order. */
  async read(send: Send) {
    const tree = (await send("Page.getFrameTree")).frameTree as FrameTree;
    const frames: { frame: Frame; depth: number }[] = [];
    const walk = (node: FrameTree, depth: number) => {
      if (frames.length >= 20) return;
      frames.push({ frame: node.frame, depth });
      for (const child of node.childFrames ?? []) walk(child, depth + 1);
    };
    walk(tree, 0);
    const lines: Line[] = [];
    const elements: Element[] = [];
    let budget = maxNodes;
    let truncated = false;
    for (const { frame, depth } of frames) {
      if (budget <= 0 || elements.length >= maxElements) {
        truncated = true;
        break;
      }
      let nodes: AXNode[];
      try {
        nodes = (
          (await send("Accessibility.getFullAXTree", {
            frameId: frame.id,
          })) as { nodes: AXNode[] }
        ).nodes;
      } catch {
        // Out-of-process frames belong to another debugger target this session cannot reach.
        if (depth > 0)
          lines.push({
            kind: "frame",
            text: `iframe ${JSON.stringify(clip(frame.url, 80))} (not expanded)`,
          });
        continue;
      }
      if (depth > 0)
        lines.push({
          kind: "frame",
          text: `frame ${JSON.stringify(clip(frame.url, 80))}`,
        });
      const result = this.collect(nodes, frame, budget, depth > 0);
      budget -= result.visited;
      truncated ||= result.truncated;
      for (const line of result.lines) lines.push(line);
      for (const element of result.elements) elements.push(element);
    }
    return {
      url: tree.frame.url,
      document: tree.frame.loaderId,
      lines,
      elements,
      truncated,
    };
  }

  private collect(
    nodes: AXNode[],
    frame: Frame,
    budget: number,
    child: boolean,
  ) {
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const root =
      nodes.find((node) => !node.parentId) ??
      nodes.find((node) => node.role?.value === "RootWebArea");
    const lines: Line[] = [];
    const elements: Element[] = [];
    let visited = 0;
    let truncated = false;
    let heading = "";
    const recent: string[] = [];
    const textOf = (id: string, skip?: string, depth = 0): string => {
      if (depth > 12 || id === skip) return "";
      const node = byId.get(id);
      if (!node) return "";
      const role = String(node.role?.value ?? "");
      if (textRoles.has(role) && !node.ignored) {
        const text = clean(node.name?.value);
        return text.includes("•") && /^•+$/.test(text) ? "" : text;
      }
      let out = "";
      for (const kid of node.childIds ?? []) {
        const part = textOf(kid, skip, depth + 1);
        if (part) out += `${out ? " " : ""}${part}`;
        if (out.length > 200) break;
      }
      return out;
    };
    const visit = (id: string, ancestors: string[]) => {
      if (visited >= budget || elements.length >= maxElements) {
        truncated = true;
        return;
      }
      const node = byId.get(id);
      if (!node) return;
      visited++;
      const role = String(node.role?.value ?? "");
      const name = clean(node.name?.value);
      const props = new Map(
        (node.properties ?? []).map((item) => [item.name, item.value?.value]),
      );
      if (!node.ignored) {
        if (role === "heading" && name) {
          heading = clip(name, 80);
          const level = Math.min(Number(props.get("level") ?? 2) || 2, 6);
          lines.push({
            kind: "heading",
            text: `${"#".repeat(level)} ${clip(name, 80)}`,
          });
        }
        if (textRoles.has(role) && name && !/^•+$/.test(name)) {
          recent.push(name);
          if (recent.length > 3) recent.shift();
        }
        const editableRoot =
          props.get("focusable") === true &&
          props.get("editable") === "richtext" &&
          role === "generic";
        const focusableNamed =
          props.get("focusable") === true &&
          name &&
          (role === "generic" || role === "img" || role === "image");
        if (
          node.backendDOMNodeId &&
          (interactive.has(role) || editableRoot || focusableNamed)
        ) {
          const rawValue = clean(node.value?.value);
          // Chrome masks secure text as bullets; neither its value nor its length is reported.
          const secure = /^•+$/.test(rawValue);
          const placeholder = clean(
            node.name?.sources?.find(
              (source) => source.type === "placeholder" && source.value?.value,
            )?.value?.value,
          );
          const states: string[] = [];
          for (const key of [
            "disabled",
            "required",
            "readonly",
            "focused",
            "selected",
            "multiselectable",
          ])
            if (props.get(key) === true) states.push(key);
          const checked = props.get("checked");
          if (checked === "true" || checked === true) states.push("checked");
          else if (checked === "mixed") states.push("mixed");
          const pressed = props.get("pressed");
          if (pressed === "true" || pressed === true) states.push("pressed");
          if (props.has("expanded"))
            states.push(props.get("expanded") ? "expanded" : "collapsed");
          if (props.get("invalid") && props.get("invalid") !== "false")
            states.push("invalid");
          const container = ancestors.find((ancestor) =>
            containers.has(String(byId.get(ancestor)?.role?.value ?? "")),
          );
          let nearby = "";
          if (container)
            nearby = clip(textOf(container, id).replace(name, "").trim(), 100);
          if (!nearby)
            nearby = clip(
              recent.filter((text) => text !== name).join(" "),
              100,
            );
          const ref = this.assign(node.backendDOMNodeId, frame, role, name);
          const element: Element = {
            ref,
            role: role === "generic" ? "editable" : role,
            name: clip(name),
            states,
            secure,
            heading,
            nearby,
            ...(secure
              ? { value: "[REDACTED]" }
              : rawValue && rawValue !== name
                ? { value: clip(rawValue, 80) }
                : {}),
            ...(placeholder && placeholder !== name
              ? { placeholder: clip(placeholder, 80) }
              : {}),
            ...(node.description?.value
              ? { description: clip(clean(node.description.value), 80) }
              : {}),
            ...(role === "link" && typeof props.get("url") === "string"
              ? { url: String(props.get("url")) }
              : {}),
            ...(child ? { frame: frame.url } : {}),
          };
          elements.push(element);
          lines.push({ kind: "element", text: format(element), ref });
          // Text inside a control is its name; it must not become the next control's context.
          return;
        }
      }
      const next = [id, ...ancestors].slice(0, 16);
      for (const kid of node.childIds ?? []) visit(kid, next);
    };
    if (root) visit(root.nodeId, []);
    return { lines, elements, visited, truncated };
  }

  private assign(
    backendNodeId: number,
    frame: Frame,
    role: string,
    name: string,
  ) {
    const key = `${frame.loaderId}:${backendNodeId}`;
    let ref = this.byNode.get(key);
    if (!ref) {
      ref = `e${this.next++}`;
      this.byNode.set(key, ref);
    }
    this.byRef.set(ref, {
      backendNodeId,
      frameId: frame.id,
      loaderId: frame.loaderId,
      role,
      name,
    });
    // Bounded: the oldest refs (long-gone documents) are forgotten first and then read as unknown.
    if (this.byRef.size > 20000) {
      const oldest = this.byRef.keys().next().value as string;
      const entry = this.byRef.get(oldest) as Entry;
      this.byRef.delete(oldest);
      this.byNode.delete(`${entry.loaderId}:${entry.backendNodeId}`);
    }
    return ref;
  }

  /** `role "name"` of a known ref (for overlay labels), or "". */
  describe(target: string) {
    const ref = TabRefs.parse(target);
    const entry = ref ? this.byRef.get(ref) : undefined;
    return entry ? JSON.stringify(entry.name.slice(0, 16)) : "";
  }

  /** Normalizes "@e5"/"e5"; anything else is not a ref. */
  static parse(target: unknown): string | undefined {
    if (typeof target !== "string") return undefined;
    const match = /^@?(e[1-9]\d{0,8})$/.exec(target.trim());
    return match?.[1];
  }

  /**
   * The backend node for a ref, after proving the ref still names the same element: same frame
   * document, node present, same role and accessible name.
   */
  async resolve(send: Send, target: string): Promise<number> {
    const ref = TabRefs.parse(target);
    if (!ref)
      fail(
        "unknown_ref",
        `${JSON.stringify(target)} is not a ref; use @e<number> from tab.snapshot() or tab.find().`,
      );
    const entry = this.byRef.get(ref);
    if (!entry)
      fail(
        "unknown_ref",
        `${ref} was not issued for tab ${this.tabId}; take a snapshot first.`,
      );
    const tree = (await send("Page.getFrameTree")).frameTree as FrameTree;
    const find = (node: FrameTree): Frame | undefined =>
      node.frame.id === entry.frameId
        ? node.frame
        : (node.childFrames ?? []).map(find).find(Boolean);
    const frame = find(tree);
    if (!frame || frame.loaderId !== entry.loaderId)
      fail(
        "stale_ref",
        `${ref} belongs to a document that was replaced (navigation or reload); take a new snapshot.`,
      );
    let current: AXNode | undefined;
    try {
      current = (
        (await send("Accessibility.getPartialAXTree", {
          backendNodeId: entry.backendNodeId,
          fetchRelatives: false,
        })) as { nodes: AXNode[] }
      ).nodes.find((node) => node.backendDOMNodeId === entry.backendNodeId);
    } catch {
      current = undefined;
    }
    if (!current || current.ignored)
      fail(
        "stale_ref",
        `${ref} (${entry.role} ${JSON.stringify(clip(entry.name, 60))}) is no longer in the page; take a new snapshot.`,
      );
    const role = String(current.role?.value ?? "");
    const name = clean(current.name?.value);
    if (role !== entry.role || name !== entry.name)
      fail(
        "stale_ref",
        `${ref} changed from ${entry.role} ${JSON.stringify(clip(entry.name, 60))} to ${role} ${JSON.stringify(clip(name, 60))}; take a new snapshot before acting.`,
      );
    return entry.backendNodeId;
  }

  /**
   * Full or diff snapshot text within a byte budget; anything larger goes to a file whose path is
   * in the text.
   */
  async snapshot(
    send: Send,
    meta: { title: string },
    options: { diff?: boolean; maxBytes?: number; headings?: boolean } = {},
  ) {
    const maxBytes = options.maxBytes ?? 6000;
    if (!Number.isInteger(maxBytes) || maxBytes < 500 || maxBytes > 100000)
      throw new TypeError("maxBytes must be an integer from 500 to 100000");
    const read = await this.read(send);
    const lines = read.lines.filter(
      (line) => line.kind !== "heading" || options.headings !== false,
    );
    const header = `Tab ${this.tabId}: ${clip(meta.title, 80)} — ${clip(read.url, 160)} (${read.elements.length} interactive${read.truncated ? ", truncated" : ""})`;
    const current = new Map(
      lines
        .filter((line) => line.ref)
        .map((line) => [line.ref as string, line.text]),
    );
    const previous = this.previous;
    this.previous = { document: read.document, lines: current };
    let body: string[];
    let title = header;
    if (options.diff !== false && previous) {
      if (previous.document !== read.document) {
        title = `${header}\nNew document: refs from the previous page are invalid.`;
        body = lines.map((line) => line.text);
      } else {
        const added: string[] = [];
        const changed: string[] = [];
        const removed: string[] = [];
        for (const [ref, text] of current) {
          const before = previous.lines.get(ref);
          if (before === undefined) added.push(`+ ${text}`);
          else if (before !== text) changed.push(`~ ${text}`);
        }
        for (const [ref, text] of previous.lines)
          if (!current.has(ref)) removed.push(`- ${text}`);
        title = `${header}\nDiff against the previous snapshot: ${added.length} added, ${removed.length} removed, ${changed.length} changed.`;
        body = [...added, ...removed, ...changed];
        if (!body.length) body = ["No interactive changes."];
      }
    } else body = lines.map((line) => line.text);
    const full = [title, ...body].join("\n");
    if (Buffer.byteLength(full) <= maxBytes)
      return {
        text: full,
        elements: read.elements,
        bytes: Buffer.byteLength(full),
      };
    const directory = artifactDirectory("snapshots");
    await mkdir(directory, { recursive: true });
    const path = resolve(
      directory,
      `tab-${this.tabId}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.txt`,
    );
    await writeFile(`${path}.partial`, full, { flag: "wx", mode: 0o600 });
    await rename(`${path}.partial`, path);
    const footer = (shown: number) =>
      `… ${body.length - shown} more lines not shown (${Buffer.byteLength(full)} bytes in all). Full ${options.diff !== false && previous ? "diff" : "snapshot"}: ${path}`;
    const kept: string[] = [title];
    let size = Buffer.byteLength(title) + Buffer.byteLength(footer(0)) + 2;
    let shown = 0;
    for (const line of body) {
      const cost = Buffer.byteLength(line) + 1;
      if (size + cost > maxBytes) break;
      kept.push(line);
      size += cost;
      shown++;
    }
    kept.push(footer(shown));
    const text = kept.join("\n");
    return {
      text,
      elements: read.elements,
      bytes: Buffer.byteLength(text),
      file: path,
      fullBytes: Buffer.byteLength(full),
    };
  }
}

function format(element: Element) {
  let text = `@${element.ref} ${element.role}`;
  if (element.name) text += ` ${JSON.stringify(element.name)}`;
  if (element.value !== undefined)
    text += ` value=${JSON.stringify(element.value)}`;
  if (element.placeholder)
    text += ` placeholder=${JSON.stringify(element.placeholder)}`;
  if (element.states.length) text += ` [${element.states.join(", ")}]`;
  return text;
}

// ---------------------------------------------------------------------------------------------
// find: deterministic ranking, no model call.

const stopwords = new Set([
  "the",
  "a",
  "an",
  "to",
  "for",
  "on",
  "in",
  "of",
  "with",
  "and",
  "my",
  "this",
  "that",
  "please",
  "click",
  "press",
  "tap",
  "find",
  "element",
  "called",
  "named",
  "labeled",
  "labelled",
  "titled",
  "says",
  "say",
  "which",
  "is",
  "at",
]);
const roleText: Record<string, string> = {
  button: "button btn",
  PopUpButton: "button dropdown menu popup select",
  ToggleButton: "button toggle",
  DisclosureTriangle: "button disclosure expand toggle",
  link: "link anchor",
  textbox: "textbox text box field input",
  searchbox: "searchbox search box field input",
  combobox: "combobox combo box dropdown select picker field input",
  listbox: "listbox list box select",
  option: "option item choice",
  checkbox: "checkbox check box tick",
  radio: "radio button option choice",
  switch: "switch toggle",
  slider: "slider range",
  spinbutton: "spinbutton number field input stepper",
  tab: "tab",
  menuitem: "menu item menuitem option",
  menuitemcheckbox: "menu item checkbox",
  menuitemradio: "menu item radio",
  treeitem: "tree item",
  editable: "editor editable text box field input",
  ColorWell: "color picker field input",
  Date: "date picker field input",
  DateTime: "date time picker field input",
  InputTime: "time picker field input",
  scrollbar: "scrollbar",
};
const synonyms: Record<string, string[]> = {
  cart: ["basket", "bag", "trolley"],
  basket: ["cart", "bag"],
  bag: ["cart", "basket"],
  search: ["find", "query", "lookup"],
  find: ["search"],
  login: ["signin", "sign", "log"],
  signin: ["login", "log", "sign"],
  logout: ["signout", "sign", "log"],
  signup: ["register", "join", "create"],
  register: ["signup", "join"],
  submit: ["send", "save", "go", "confirm"],
  send: ["submit"],
  save: ["submit", "store"],
  close: ["dismiss", "cancel", "x"],
  dismiss: ["close"],
  next: ["continue", "forward"],
  continue: ["next", "proceed"],
  back: ["previous", "prev", "return"],
  previous: ["back", "prev"],
  email: ["mail", "e-mail"],
  mail: ["email"],
  password: ["passcode", "passphrase", "pass"],
  delete: ["remove", "trash"],
  remove: ["delete"],
  menu: ["navigation", "hamburger"],
  phone: ["telephone", "mobile", "tel"],
  quantity: ["qty", "amount"],
  qty: ["quantity"],
  buy: ["purchase", "checkout", "order"],
  checkout: ["buy", "pay", "purchase"],
  name: ["fullname"],
  message: ["comment", "note"],
  comment: ["message", "reply"],
};

const tokenize = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
const stem = (token: string) =>
  token.length > 4
    ? token.replace(/(ings|ing|ers|er|es|ed|s)$/, "")
    : token.length > 3
      ? token.replace(/s$/, "")
      : token;

/** How well one query token matches a field's tokens: 1 exact, then stem, prefix, synonym. */
function tokenMatch(token: string, fieldTokens: string[]) {
  let best = 0;
  const tokenStem = stem(token);
  for (const field of fieldTokens) {
    if (field === token) return 1;
    if (stem(field) === tokenStem) best = Math.max(best, 0.9);
    else if (
      token.length >= 3 &&
      field.length >= 3 &&
      (field.startsWith(token) || token.startsWith(field))
    )
      best = Math.max(best, 0.75);
    else if (synonyms[token]?.includes(field)) best = Math.max(best, 0.7);
  }
  return best;
}

export type FindMatch = {
  ref: string;
  role: string;
  name: string;
  score: number;
  reasons: string[];
  value?: string;
  placeholder?: string;
  nearby?: string;
};

/** Ranks the snapshot's elements for a natural-language-ish description. */
export function rankElements(
  elements: Element[],
  query: unknown,
  limit = 20,
): { query: string; total: number; matches: FindMatch[]; hint?: string } {
  if (typeof query !== "string" || !query.trim() || query.length > 200)
    fail(
      "invalid_query",
      "find(query) needs a description of 1 to 200 characters, such as 'search box' or 'add to cart button'.",
    );
  if (!Number.isInteger(limit) || limit < 1 || limit > 20)
    throw new TypeError("limit must be an integer from 1 to 20");
  const words = tokenize(query).filter((word) => !stopwords.has(word));
  if (!words.length)
    fail(
      "invalid_query",
      `${JSON.stringify(query)} has no descriptive words; name the control, its label or nearby text.`,
    );
  const scored: FindMatch[] = [];
  for (const element of elements) {
    const fields: [string, string, number][] = [
      ["name", element.name, 1],
      ["placeholder", element.placeholder ?? "", 0.9],
      ["role", `${element.role} ${roleText[element.role] ?? ""}`, 0.8],
      ["description", element.description ?? "", 0.6],
      ["value", element.secure ? "" : (element.value ?? ""), 0.5],
      ["nearby", element.nearby, 0.4],
      ["heading", element.heading, 0.3],
      [
        "link",
        element.url ? element.url.replace(/^[a-z]+:\/\/[^/]+/i, "") : "",
        0.3,
      ],
    ];
    const tokenized = fields.map(
      ([field, text, weight]) => [field, text, weight, tokenize(text)] as const,
    );
    let total = 0;
    const hits = new Map<string, string[]>();
    for (const word of words) {
      let best = 0;
      let where = "";
      for (const [field, , weight, tokens] of tokenized) {
        const value = tokenMatch(word, tokens) * weight;
        if (value > best) {
          best = value;
          where = field;
        }
      }
      if (best > 0) {
        total += best;
        hits.set(where, [...(hits.get(where) ?? []), word]);
      }
    }
    const coverage = total / words.length;
    let score = coverage * 70;
    const reasons: string[] = [];
    // The query names the whole label (not just shares a word with it): "add to cart" fully
    // describes "Add to cart" but not "Add to cart and checkout".
    const covered = (text: string) => {
      const core = tokenize(text).filter((word) => !stopwords.has(word));
      return (
        core.length > 0 &&
        core.length <= 8 &&
        core.every((token) =>
          words.some((word) => tokenMatch(word, [token]) >= 0.9),
        )
      );
    };
    if (covered(element.name)) {
      score += 20;
      reasons.push(`whole name ${JSON.stringify(element.name)} matched`);
    } else if (element.placeholder && covered(element.placeholder)) {
      score += 12;
      reasons.push(
        `whole placeholder ${JSON.stringify(element.placeholder)} matched`,
      );
    }
    // Unmatched words count against the element, so "add to cart button" prefers the button.
    const missing = words.filter(
      (word) => ![...hits.values()].some((list) => list.includes(word)),
    );
    if (coverage < 0.5 && !reasons.length) continue;
    for (const [field, list] of hits) {
      const text =
        field === "role"
          ? element.role
          : field === "nearby"
            ? element.nearby
            : field === "heading"
              ? element.heading
              : field === "link"
                ? (element.url ?? "")
                : (fields.find(([name]) => name === field)?.[1] ?? "");
      reasons.push(
        `${field} ${JSON.stringify(clip(text, 60))} matches ${list.join(", ")}`,
      );
    }
    if (missing.length) reasons.push(`no match for ${missing.join(", ")}`);
    if (element.states.includes("disabled")) {
      score -= 5;
      reasons.push("disabled");
    }
    scored.push({
      ref: element.ref,
      role: element.role,
      name: element.name,
      score: Math.round(score * 10) / 10,
      reasons,
      ...(element.value !== undefined ? { value: element.value } : {}),
      ...(element.placeholder ? { placeholder: element.placeholder } : {}),
      ...(element.nearby ? { nearby: element.nearby } : {}),
    });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score || a.ref.localeCompare(b.ref, "en", { numeric: true }),
  );
  if (!scored.length)
    return {
      query,
      total: 0,
      matches: [],
      hint: "Nothing matched. Use words from the control's label, placeholder or nearby text, or call tab.snapshot().",
    };
  const top = scored[0].score;
  const tier = scored.filter((match) => match.score >= top - 0.5);
  if (tier.length > limit) {
    const examples = [
      ...new Set(tier.map((match) => match.nearby).filter(Boolean)),
    ]
      .slice(0, 3)
      .map((text) => JSON.stringify(clip(String(text), 40)));
    fail(
      "find_ambiguous",
      `${tier.length} elements match ${JSON.stringify(query)} equally well (limit ${limit}). Add distinguishing words${examples.length ? `, for example nearby text such as ${examples.join(", ")}` : ""}, or use tab.snapshot().`,
    );
  }
  return { query, total: scored.length, matches: scored.slice(0, limit) };
}
