import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryArg, summaryInput } from "./activity.js";
import { AppContentWorker } from "./consent.js";
import { NativeError } from "./native.js";
import type { WaitCondition } from "./waits.js";
import {
  type Cache,
  describeTarget,
  type Expectation,
  errorCode,
  type NativeCall,
  type PathLevel,
  pollUntil,
  Replayer,
  type ReplayOptions,
  type ReplayReport,
  type Step,
  type StepKind,
  stepKinds,
  type Target,
  templateNames,
  toolResult,
} from "./workflow-replay.js";

/** Compiled workflows: recording, storage and replay (docs/features/workflows.md). */
export const workflowFormat = "macos-computer-use/workflow@1";
export type Param = { description: string; default?: string; secret?: boolean };
export type Workflow = {
  format: typeof workflowFormat;
  name: string;
  description?: string;
  recordedAt: string;
  source: "session" | "demonstration";
  apps: string[];
  params: Record<string, Param>;
  steps: Step[];
  notes?: string[];
};

/** The name carries the code too: the js service reports errors as `${name}: ${message}`. */
export const fail = (code: string, message: string): never => {
  const error = new NativeError(code, message);
  error.name = code;
  throw error;
};

// MARK: Storage

export function workflowDirectory(): string {
  return resolve(
    process.env.MACOS_COMPUTER_USE_WORKFLOW_DIR ??
      resolve(
        homedir(),
        "Library/Application Support/macos-computer-use/workflows",
      ),
  );
}
const namePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function checkName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !namePattern.test(name) ||
    name.includes("..")
  )
    fail(
      "invalid_workflow_name",
      "Workflow names are 1–64 characters of a-z, 0-9, '.', '_' and '-', starting with a letter or digit.",
    );
  return name as string;
}
const fileFor = (name: string) =>
  resolve(workflowDirectory(), `${checkName(name)}.workflow.js`);

async function safeDirectory(): Promise<string> {
  const directory = workflowDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o022) !== 0
  )
    fail(
      "workflow_storage_unsafe",
      `${directory} must be a directory owned by you, not a link, and not writable by others.`,
    );
  return directory;
}
async function existing(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (
    info &&
    (info.isSymbolicLink() || !info.isFile() || info.uid !== process.getuid?.())
  )
    fail(
      "workflow_storage_unsafe",
      `${path} is a link, not a regular file, or owned by another user.`,
    );
  return info;
}
async function writeAtomic(path: string, text: string, overwrite = true) {
  const directory = await safeDirectory();
  const temporary = resolve(directory, `.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (overwrite) await rename(temporary, path);
    // An existence check followed by rename is not exclusive: concurrent sessions could all
    // report success while overwriting each other. A same-directory hard link publishes the
    // complete file atomically only if the destination is still absent.
    else await link(temporary, path);
  } catch (error) {
    if (!overwrite && (error as NodeJS.ErrnoException).code === "EEXIST")
      fail(
        "workflow_exists",
        `Workflow ${path} was saved by another session. Nothing was overwritten.`,
      );
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 32);

export async function saveWorkflow(
  workflow: Workflow,
  overwrite = false,
): Promise<{ path: string; source: string; hash: string }> {
  const path = fileFor(workflow.name);
  await safeDirectory();
  if ((await existing(path)) && !overwrite)
    fail(
      "workflow_exists",
      `Workflow ${workflow.name} exists. Pass overwrite: true to replace it.`,
    );
  const problems = validateWorkflow(workflow);
  if (problems.length)
    fail("workflow_invalid", `Not saved: ${problems.slice(0, 5).join("; ")}`);
  const source = renderWorkflow(workflow);
  await writeAtomic(path, source, overwrite);
  return { path, source, hash: hash(source) };
}
export async function loadWorkflow(name: string) {
  const path = fileFor(name);
  await safeDirectory();
  if (!(await existing(path)))
    fail(
      "workflow_not_found",
      `No workflow named ${name} in ${workflowDirectory()}`,
    );
  const source = await readFile(path, "utf8");
  const workflow = parseWorkflow(source);
  const problems = validateWorkflow(workflow);
  if (problems.length)
    fail("workflow_invalid", `${path}: ${problems.slice(0, 5).join("; ")}`);
  return { path, source, workflow, hash: hash(source) };
}
export async function listWorkflows() {
  const directory = await safeDirectory();
  const names = (await readdir(directory))
    .filter((file) => file.endsWith(".workflow.js"))
    .map((file) => file.slice(0, -".workflow.js".length))
    .filter((name) => namePattern.test(name))
    .sort();
  return Promise.all(
    names.map(async (name) => {
      try {
        const { workflow, path } = await loadWorkflow(name);
        return {
          name,
          path,
          description: workflow.description,
          source: workflow.source,
          recordedAt: workflow.recordedAt,
          apps: workflow.apps,
          steps: workflow.steps.length,
          params: Object.keys(workflow.params),
        };
      } catch (error) {
        return { name, error: errorCode(error), message: String(error) };
      }
    }),
  );
}
export async function deleteWorkflow(name: string) {
  const path = fileFor(name);
  if (!(await existing(path)))
    fail("workflow_not_found", `No workflow named ${name}`);
  await rm(path);
  return { deleted: name, path };
}
/** Applies cache updates only to the file the replay loaded (same hash). */
export async function saveCache(
  name: string,
  loadedHash: string,
  updates: { id: number; cache: Cache }[],
) {
  if (!updates.length) return { saved: false, reason: "nothing to update" };
  const current = await loadWorkflow(name);
  if (current.hash !== loadedHash)
    return {
      saved: false,
      reason: "the workflow file changed since the replay loaded it",
    };
  const byId = new Map(updates.map((item) => [item.id, item.cache]));
  for (const step of current.workflow.steps) {
    const cache = byId.get(step.id);
    if (cache) step.cache = cache;
  }
  const source = renderWorkflow(current.workflow);
  await writeAtomic(current.path, source);
  return { saved: true, updated: updates.length, hash: hash(source) };
}

// MARK: File format

const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, " ");
export function describeCondition(condition: WaitCondition): string {
  switch (condition.kind) {
    case "element": {
      const match = condition.match;
      const what = describeTarget({
        role: match.role,
        identifier: match.identifier,
        name: match.title ?? match.description,
      });
      const value =
        match.value !== undefined ? ` has value "${match.value}"` : "";
      return condition.state === "appears"
        ? `${what}${value || " is shown"}`
        : `${what} ${condition.state}`;
    }
    case "window":
      return `window "${condition.title ?? ""}" ${condition.event}`;
    default:
      return JSON.stringify(condition);
  }
}
export function renderWorkflow(workflow: Workflow): string {
  const example = Object.fromEntries(
    Object.entries(workflow.params)
      .filter(([, param]) => !param.secret)
      .map(([key, param]) => [key, param.default ?? "…"]),
  );
  const lines = [
    `// macOS Computer Use workflow "${workflow.name}". Review it before running it.`,
    `// Recorded ${workflow.recordedAt} from ${workflow.source === "demonstration" ? "a demonstration by the user" : "an agent session"}; ${workflow.steps.length} steps in ${workflow.apps.join(", ") || "no app"}.`,
    `// Run without a model: await cua.workflows.run(${JSON.stringify(workflow.name)}, ${JSON.stringify(example)})`,
    `//   or the macos_workflow tool: {"action":"run","name":${JSON.stringify(workflow.name)},"params":${JSON.stringify(example)}}`,
    "// Replay resolves each target freshly (cache, identifier, role and name, ancestor path, OCR text),",
    "// waits for it, acts in the background, checks the expectation and stops at the first divergence.",
    "// Replay parses the object below as JSON and never executes this file: keep it JSON.",
  ];
  if (workflow.description)
    lines.push("//", `// ${oneLine(workflow.description)}`);
  const params = Object.entries(workflow.params);
  if (params.length) {
    lines.push("//", "// Parameters:");
    for (const [key, param] of params)
      lines.push(
        `//   ${key}: ${oneLine(param.description)}${param.secret ? " (secret: never stored; the user enters it)" : param.default !== undefined ? ` (default ${JSON.stringify(oneLine(param.default))})` : " (required)"}`,
      );
  }
  lines.push("//", "// Steps:");
  for (const step of workflow.steps) {
    lines.push(
      `//   ${step.id}. ${oneLine(`${step.label ? `${step.label}: ` : ""}${step.summary ?? step.do}`)}`,
    );
    if (step.expect && (step.expect.conditions.length || step.expect.target))
      lines.push(
        `//      expect: ${oneLine(
          [
            ...(step.expect.target
              ? [
                  `the target ${Object.entries(step.expect.target)
                    .map(([key, value]) => `has ${key} "${value}"`)
                    .join(" and ")}`,
                ]
              : []),
            ...step.expect.conditions.map(describeCondition),
          ].join("; "),
        )}`,
      );
    else if (step.do === "wait")
      lines.push("//      (the wait is its own check)");
    else if (step.expect === null)
      lines.push("//      expect: nothing observed (unverified at replay)");
  }
  if (workflow.notes?.length) {
    lines.push("//", "// Recording notes:");
    for (const note of workflow.notes) lines.push(`//   - ${oneLine(note)}`);
  }
  return `${lines.join("\n")}\nexport default ${JSON.stringify(workflow, null, 2)};\n`;
}
export function parseWorkflow(source: string): Workflow {
  const marker = "\nexport default ";
  const start = source.indexOf(marker);
  if (start < 0)
    fail("workflow_invalid", "The file has no `export default {…}` object");
  const body = source
    .slice(start + marker.length)
    .trim()
    .replace(/;$/, "");
  try {
    return JSON.parse(body) as Workflow;
  } catch (error) {
    return fail(
      "workflow_invalid",
      `The exported object must stay JSON (${(error as Error).message})`,
    );
  }
}
const targetRequired = new Set<StepKind>([
  "click",
  "set_value",
  "secondary_action",
  "select_text",
  "scroll",
  "scroll_to",
  "drag",
]);
export function validateWorkflow(workflow: Workflow): string[] {
  const problems: string[] = [];
  if (!workflow || typeof workflow !== "object") return ["not an object"];
  if (workflow.format !== workflowFormat)
    problems.push(`format must be ${workflowFormat}`);
  if (typeof workflow.name !== "string" || !namePattern.test(workflow.name))
    problems.push("name is invalid");
  if (!workflow.params || typeof workflow.params !== "object")
    problems.push("params must be an object");
  if (!Array.isArray(workflow.steps) || workflow.steps.length > 500)
    return [...problems, "steps must be an array of at most 500 steps"];
  const declared = new Set(Object.keys(workflow.params ?? {}));
  for (const [key, param] of Object.entries(workflow.params ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key))
      problems.push(`params.${key}: invalid name`);
    if (param.default !== undefined && typeof param.default !== "string")
      problems.push(`params.${key}.default must be a string`);
    if (param.secret && param.default !== undefined)
      problems.push(`params.${key}: a secret parameter cannot have a default`);
  }
  const ids = new Set<number>();
  for (const [index, step] of workflow.steps.entries()) {
    const at = `steps[${index}]`;
    if (!Number.isInteger(step?.id) || ids.has(step.id))
      problems.push(`${at}.id must be a unique integer`);
    ids.add(step?.id);
    if (!stepKinds.includes(step?.do)) {
      problems.push(`${at}.do is not one of ${stepKinds.join(", ")}`);
      continue;
    }
    if (typeof step.app !== "string" || !step.app)
      problems.push(`${at}.app is required`);
    const target = step.target;
    if (targetRequired.has(step.do) && !target)
      problems.push(`${at}.target is required for ${step.do}`);
    for (const [key, item] of [
      ["target", target],
      ["to", step.to],
    ] as const) {
      if (!item) continue;
      if (item.elementId !== undefined)
        problems.push(`${at}.${key}: element ids are session-local`);
      if (!item.role && !item.text && !(item.fragile && item.point))
        problems.push(`${at}.${key} needs a role, text or a fragile point`);
    }
    if (step.do === "drag" && !step.to) problems.push(`${at}.to is required`);
    if (
      step.options !== undefined &&
      (typeof step.options !== "object" || Array.isArray(step.options))
    )
      problems.push(`${at}.options must be an object`);
    if (step.expect && !Array.isArray(step.expect.conditions))
      problems.push(`${at}.expect.conditions must be an array`);
    if (step.do === "menu" && !step.menuPath?.length)
      problems.push(`${at}.menuPath is required`);
    if (step.do === "press_key" && !step.key)
      problems.push(`${at}.key is required`);
    if (step.do === "wait" && !step.conditions?.length)
      problems.push(`${at}.conditions are required`);
    if (
      ["set_value", "type_text", "paste"].includes(step.do) &&
      !step.secret &&
      typeof step.value !== "string"
    )
      problems.push(`${at}.value is required`);
    for (const name of templateNames(step))
      if (!declared.has(name))
        problems.push(`${at} uses undeclared parameter {{${name}}}`);
  }
  return problems;
}

// MARK: Recording

type Row = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  secure?: boolean;
};
type Observation = {
  observationId: string;
  app: { pid: number; bundleId: string; name: string };
  elements: Row[];
  windows: { windowId: number; title: string }[];
};
type Described = {
  found?: boolean;
  app: { pid: number; bundleId: string; name: string };
  elementId?: string;
  element?: {
    role: string;
    subrole?: string;
    identifier?: string;
    name?: string;
    nameSource?: string;
    index?: number;
    secure?: boolean;
    value?: string;
  };
  window?: { title: string };
  path?: PathLevel[];
  relativePoint?: { x: number; y: number };
};
type Draft = Omit<Step, "id"> & {
  rawValue?: string;
  pre?: Observation;
  postSeen?: boolean;
  targetId?: string;
};
const structuralRoles = new Set([
  "AXGroup",
  "AXUnknown",
  "AXScrollArea",
  "AXSplitGroup",
  "AXLayoutArea",
  "AXWindow",
  "AXApplication",
  "AXSheet",
  "",
]);
const noisyRoles = new Set([
  "AXScrollBar",
  "AXValueIndicator",
  "AXSplitter",
  "AXGrowArea",
  "AXMenuBar",
  "AXMenuBarItem",
  "AXMenu",
  "AXMenuItem",
]);

type Box = { x: number; y: number; width: number; height: number };
/** Whether the element under a point is itself a control rather than the container around it. */
function hasMeaning(described?: Described) {
  const element = described?.element;
  return Boolean(
    described?.found && element && !structuralRoles.has(element.role),
  );
}

/** A recorded target: semantic whenever anything semantic is there. */
export function targetFrom(described?: Described): Target | undefined {
  if (!described?.found || !described.element) return undefined;
  const element = described.element;
  const window = described.window?.title
    ? { title: described.window.title }
    : undefined;
  const semantic =
    Boolean(element.identifier || element.name) ||
    !structuralRoles.has(element.role);
  if (!semantic && described.relativePoint)
    return { window, point: described.relativePoint, fragile: true };
  return {
    ...(window ? { window } : {}),
    role: element.role,
    ...(element.subrole ? { subrole: element.subrole } : {}),
    ...(element.identifier ? { identifier: element.identifier } : {}),
    ...(element.name
      ? { name: element.name, nameSource: element.nameSource }
      : {}),
    ...(element.index !== undefined && element.index >= 0
      ? { index: element.index }
      : {}),
    ...(described.path ? { path: described.path } : {}),
    ...(element.name && ["title", "value"].includes(element.nameSource ?? "")
      ? { text: element.name }
      : {}),
  };
}
function paramName(target: Target | undefined, used: Set<string>): string {
  const source =
    target?.identifier?.split(/[.:/]/).pop() || target?.name || "text";
  const words = source
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .filter(
      (word) =>
        !/^(field|text|input|textfield)$/i.test(word) || source.length < 6,
    );
  let base = words
    .map((word, index) =>
      index === 0
        ? word.toLowerCase()
        : word[0].toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join("")
    .slice(0, 32);
  if (!/^[A-Za-z_]/.test(base)) base = `text${base}`;
  let name = base || "text";
  for (let n = 2; used.has(name); n++) name = `${base}${n}`;
  used.add(name);
  return name;
}

function summarize(step: Omit<Step, "id">): string {
  const target = describeTarget(step.target);
  switch (step.do) {
    case "click":
      return `${step.button === "right" ? "Right-click" : (step.count ?? 1) > 1 ? "Double-click" : "Click"} ${target}`;
    case "set_value":
      return `Set ${target} to ${step.secret ? "a secret the user enters" : step.value}`;
    case "type_text":
      return `Type ${step.value} into ${target || "the focused field"}`;
    case "paste":
      return `Paste ${step.value} into ${target || "the focused field"}`;
    case "press_key":
      return `Press ${step.key}`;
    case "secondary_action":
      return `Perform ${step.action} on ${target}`;
    case "select_text":
      return `Select "${step.value}" in ${target}`;
    case "scroll":
    case "scroll_to":
      return `Scroll ${target} (${JSON.stringify(step.scroll ?? {})})`;
    case "menu":
      return `Choose menu ${step.menuPath?.join(" > ")}`;
    case "drag":
      return `Drag from ${target} to ${describeTarget(step.to)}`;
    case "wait":
      return `Wait until ${(step.conditions ?? []).map(describeCondition).join(step.mode === "all" ? " and " : " or ")}`;
    case "launch":
      return `Open ${step.app}`;
    case "activate":
      return `Bring ${step.app} to the front (needs the foreground policy)`;
    case "window":
      return `Window ${step.window?.operation}`;
  }
}

/** Builds a validated workflow from drafts: parameters, templates and summaries. */
export function finalize(
  name: string,
  drafts: Draft[],
  options: {
    source: Workflow["source"];
    description?: string;
    keepValues?: boolean;
    notes?: string[];
  },
): Workflow {
  const params: Record<string, Param> = {};
  const used = new Set<string>();
  const replacements: [string, string][] = [];
  const steps: Step[] = drafts.map((draft, index) => {
    const {
      rawValue,
      pre: _pre,
      postSeen: _post,
      targetId: _target,
      ...step
    } = draft;
    if (["set_value", "type_text", "paste"].includes(step.do)) {
      const param = paramName(step.target, used);
      const where = describeTarget(step.target) || "the focused field";
      if (step.secret) {
        params[param] = {
          description: `Secret entered in ${where}`,
          secret: true,
        };
        delete step.value;
      } else {
        params[param] = {
          description: `Text ${step.do === "set_value" ? "set in" : "typed into"} ${where}`,
          ...(options.keepValues !== false && rawValue !== undefined
            ? { default: rawValue }
            : {}),
        };
        step.value = `{{${param}}}`;
        if (rawValue && rawValue.length >= 2)
          replacements.push([rawValue, `{{${param}}}`]);
      }
      step.param = param;
    }
    return { id: index + 1, ...step };
  });
  // Longest first, so "Ada Lovelace" is templated before "Ada".
  replacements.sort((a, b) => b[0].length - a[0].length);
  const template = <T>(value: T): T => {
    if (typeof value === "string") {
      let text: string = value;
      for (const [raw, param] of replacements)
        text = text.split(raw).join(param);
      return text as T;
    }
    if (Array.isArray(value)) return value.map(template) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, template(item)]),
      ) as T;
    return value;
  };
  for (const step of steps) {
    if (step.expect) step.expect = template(step.expect);
    if (step.target?.name) step.target = template(step.target);
    if (step.conditions) step.conditions = template(step.conditions);
    step.summary = summarize(step);
  }
  return {
    format: workflowFormat,
    name,
    ...(options.description ? { description: options.description } : {}),
    recordedAt: new Date().toISOString(),
    source: options.source,
    apps: [...new Set(steps.map((step) => step.app))],
    params,
    steps,
    ...(options.notes?.length ? { notes: options.notes } : {}),
  };
}

const recordedOperations = new Set([
  "click",
  "set_value",
  "type_text",
  "paste",
  "press_key",
  "secondary_action",
  "select_text",
  "scroll",
  "scroll_to",
  "menu_invoke",
  "drag",
]);
const uncertain = new Set([
  "worker_timeout",
  "worker_disconnected",
  "server_closed",
  "worker_protocol_error",
]);

class Recording {
  readonly started = new Date();
  readonly drafts: Draft[] = [];
  readonly notes: string[] = [];
  private readonly observations = new Map<string, Observation>();
  private readonly texts = new Map<
    string,
    Map<string, { text: string; x: number; y: number; box: Box }>
  >();
  /** The latest OCR read per app pid, to recognize a cua click on a text line (sent as a point). */
  private readonly latestText = new Map<
    number,
    { text: string; box: Box; line: boolean }[]
  >();
  private browserNoted = false;
  constructor(
    readonly name: string,
    readonly options: {
      description?: string;
      keepValues?: boolean;
      overwrite?: boolean;
    },
    private readonly describe: (
      args: Record<string, unknown>,
    ) => Promise<Described | undefined>,
  ) {}
  note(text: string) {
    if (this.notes.length < 200) this.notes.push(text);
  }
  get full() {
    if (this.drafts.length < 500) return false;
    this.note("workflow_too_long: steps after the 500th were not recorded");
    return true;
  }
  observationOf(id: unknown) {
    return typeof id === "string" ? this.observations.get(id) : undefined;
  }
  appOf(identity: unknown): string {
    const text = String(identity ?? "");
    for (const observation of [...this.observations.values()].reverse()) {
      const app = observation.app;
      if ([app.bundleId, app.name, String(app.pid)].includes(text))
        return app.bundleId || text;
    }
    return text;
  }
  browserCall() {
    if (this.browserNoted) return;
    this.browserNoted = true;
    this.note(
      "Browser (Playwright) calls are not native calls and were not recorded.",
    );
  }
  textTarget(observationId: unknown, textId: unknown) {
    return this.texts.get(String(observationId))?.get(String(textId));
  }
  /** The OCR line under a point from the app's latest text read (a cua click on a text id). */
  textAt(pid: number | undefined, x: number, y: number) {
    if (pid === undefined) return undefined;
    const inside = (this.latestText.get(pid) ?? []).filter(
      ({ box, line }) =>
        line &&
        x >= box.x &&
        y >= box.y &&
        x <= box.x + box.width &&
        y <= box.y + box.height,
    );
    return inside.length === 1 ? inside[0].text : undefined;
  }

  /** Every observation the session receives: remembers it and completes pending expectations. */
  async observed(value: Record<string, unknown> | null | undefined) {
    if (
      !value ||
      typeof value.observationId !== "string" ||
      !Array.isArray(value.elements)
    )
      return;
    const observation = value as unknown as Observation;
    this.observations.set(observation.observationId, observation);
    if (this.observations.size > 24)
      this.observations.delete(this.observations.keys().next().value as string);
    const ocr = value.ocr as
      | {
          lines?: {
            id: string;
            text: string;
            bounds: { x: number; y: number; width: number; height: number };
            words?: {
              id: string;
              text: string;
              bounds: { x: number; y: number; width: number; height: number };
            }[];
          }[];
        }
      | undefined;
    if (ocr?.lines) {
      const map = new Map<
        string,
        { text: string; x: number; y: number; box: Box }
      >();
      const boxes: { text: string; box: Box; line: boolean }[] = [];
      for (const line of ocr.lines)
        for (const item of [line, ...(line.words ?? [])]) {
          map.set(item.id, {
            text: item.text,
            x: item.bounds.x + item.bounds.width / 2,
            y: item.bounds.y + item.bounds.height / 2,
            box: item.bounds,
          });
          boxes.push({
            text: item.text,
            box: item.bounds,
            line: item === line,
          });
        }
      this.texts.set(observation.observationId, map);
      this.latestText.set(observation.app.pid, boxes);
      if (this.texts.size > 8)
        this.texts.delete(this.texts.keys().next().value as string);
    }
    for (const draft of this.drafts) {
      if (draft.postSeen || !draft.pre) continue;
      if (draft.pre.app.pid !== observation.app.pid) continue;
      draft.postSeen = true;
      draft.expect = await this.expectation(draft, observation);
    }
  }

  /**
   * What changed between the observation an action used and the next one of the same app. A
   * change of the acted element is kept relative to the step's target (checked on the freshly
   * resolved element at replay, so it survives relabeling); other elements match by role and
   * their text, with the identifier only when they have no text.
   */
  private async expectation(
    draft: Draft,
    post: Observation,
  ): Promise<Expectation | null> {
    const pre = draft.pre as Observation;
    const conditions: WaitCondition[] = [];
    let target: Expectation["target"];
    const before = new Map(pre.elements.map((row) => [row.elementId, row]));
    const preWindows = new Set(pre.windows.map((window) => window.windowId));
    for (const window of post.windows)
      if (!preWindows.has(window.windowId) && window.title)
        conditions.push({
          kind: "window",
          event: "created",
          title: window.title,
          exact: true,
        });
    const changed = post.elements.filter((row) => {
      if (
        row.secure ||
        noisyRoles.has(row.role) ||
        structuralRoles.has(row.role)
      )
        return false;
      const old = before.get(row.elementId);
      if (!old) return Boolean(row.value || row.title);
      return old.value !== row.value || old.title !== row.title;
    });
    const own = changed.find((row) => row.elementId === draft.targetId);
    if (own && draft.target?.role) {
      const old = before.get(own.elementId);
      target = {
        ...(old?.value !== own.value ? { value: own.value } : {}),
        ...(old && old.title !== own.title ? { title: own.title } : {}),
      };
    }
    const others = changed
      .filter((row) => row !== own)
      .sort(
        (a, b) =>
          (a.role === "AXStaticText" ? 0 : 2) +
          (before.has(a.elementId) ? 0 : 1) -
          ((b.role === "AXStaticText" ? 0 : 2) +
            (before.has(b.elementId) ? 0 : 1)),
      );
    for (const row of others.slice(0, own ? 1 : 2)) {
      const text = row.value || row.title;
      const short = text.length < 3;
      const identifier = short
        ? (
            await this.describe({
              observationId: post.observationId,
              elementId: row.elementId,
            })
          )?.element?.identifier
        : undefined;
      conditions.push({
        kind: "element",
        state: "appears",
        match: {
          role: row.role,
          ...(identifier ? { identifier } : {}),
          ...(row.value ? { value: row.value } : {}),
          ...(row.title && row.role !== "AXStaticText"
            ? { title: row.title }
            : {}),
          exact: true,
        },
      });
    }
    if (!conditions.length && !target) {
      const present = new Set(post.elements.map((row) => row.elementId));
      const gone = pre.elements.find(
        (row) =>
          !present.has(row.elementId) &&
          row.title &&
          !noisyRoles.has(row.role) &&
          !structuralRoles.has(row.role),
      );
      if (gone)
        conditions.push({
          kind: "element",
          state: "disappears",
          match: { role: gone.role, title: gone.title, exact: true },
        });
    }
    if (!conditions.length && !target) return null;
    return {
      conditions: conditions.slice(0, 3),
      ...(target ? { target } : {}),
    };
  }

  add(draft: Draft) {
    if (this.full) return;
    this.drafts.push(draft);
  }
}

// MARK: The recording worker (server process)

export type WorkflowStatus = {
  recording: boolean;
  name?: string;
  steps?: number;
  notes?: number;
  startedAt?: string;
};

/**
 * The server's native worker. While a recording runs it sees every native call of this MCP
 * session (direct tools and the js runtime's cua calls alike) and turns dispatched actions into
 * semantic steps. The `workflow` method is answered here and never reaches the Swift worker.
 */
export class WorkflowWorker extends AppContentWorker {
  private recording?: Recording;
  get isRecording() {
    return this.recording !== undefined;
  }
  override async request(
    method: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (method === "workflow") return this.workflowAction(args);
    const recording = this.recording;
    // MCP request cancellation (macos_batch) must reach the native request.
    if (!recording) return super.request(method, args, signal);
    if (method === "act") return this.recordAct(recording, args);
    if (method === "browser_activity") recording.browserCall();
    let result: Record<string, unknown>;
    try {
      result = await super.request(method, args, signal);
    } catch (error) {
      if (["start_app", "activate_app", "window"].includes(method))
        recording.note(`${method} was not recorded: ${errorCode(error)}`);
      throw error;
    }
    await recording.observed(
      method === "wait"
        ? (result.observation as Record<string, unknown>)
        : result,
    );
    const app = recording.appOf(
      (result.app as { bundleId?: string } | undefined)?.bundleId ?? args.app,
    );
    const label =
      typeof args.summary === "string" && args.summary.trim()
        ? { label: args.summary.trim().slice(0, 200) }
        : {};
    if (method === "start_app")
      recording.add({
        ...label,
        do: "launch",
        app,
        launch: args.placement ? { placement: args.placement } : {},
        expect: null,
      });
    else if (method === "activate_app")
      recording.add({ ...label, do: "activate", app, expect: null });
    else if (method === "window" && args.operation !== "get") {
      const { app: _app, operation, summary: _summary, ...rest } = args;
      recording.add({
        ...label,
        do: "window",
        app,
        window: { operation: String(operation), args: rest },
        expect: null,
      });
    } else if (method === "wait" && args.app) {
      recording.add({
        do: "wait",
        app,
        conditions: args.conditions as WaitCondition[],
        mode: (args.mode as "any" | "all") ?? "any",
        ...(typeof args.timeoutMs === "number"
          ? { timeoutMs: args.timeoutMs }
          : {}),
        expect: null,
      });
    }
    return result;
  }

  private async describe(args: Record<string, unknown>) {
    try {
      return (await super.request(
        "workflow_describe",
        args,
      )) as unknown as Described;
    } catch {
      return undefined;
    }
  }

  private async recordAct(recording: Recording, args: Record<string, unknown>) {
    const operation = String(args.operation ?? "");
    // While recording, each step needs the observation it was decided on (its expectations are
    // inferred from it), so actions return no next observation (docs/features/tool-loop.md).
    const plain = { ...args, successor: false };
    if (!recordedOperations.has(operation)) {
      const result = await super.request("act", plain);
      recording.note(
        `${operation} is not part of compiled workflows and was not recorded; replay does not repeat it`,
      );
      return result;
    }
    const observationId = args.observationId;
    const pre = recording.observationOf(observationId);
    const elementId = args.elementId ?? args.targetElementId;
    let target: Described | undefined;
    let to: Described | undefined;
    let ocrText: string | undefined;
    if (elementId !== undefined)
      target = await this.describe({ observationId, elementId });
    else if (args.target === "focused")
      target = await this.describe({ observationId, focused: true });
    else if (args.textId !== undefined) {
      const text = recording.textTarget(observationId, args.textId);
      ocrText = text?.text;
      if (text)
        target = await this.describe({ observationId, x: text.x, y: text.y });
    } else if (typeof args.x === "number" && typeof args.y === "number") {
      target = await this.describe({ observationId, x: args.x, y: args.y });
      // A point click on what the app has no element for: the OCR line there, if one was read.
      if (operation === "click" && !hasMeaning(target))
        ocrText = recording.textAt(
          pre?.app.pid ?? target?.app?.pid,
          args.x,
          args.y,
        );
    }
    if (operation === "drag" && typeof args.to_x === "number")
      to = await this.describe({ observationId, x: args.to_x, y: args.to_y });
    const focus = ["type_text", "paste"].includes(operation)
      ? await this.describe({ observationId, focused: true })
      : undefined;
    let result: Record<string, unknown>;
    try {
      result = await super.request("act", plain);
    } catch (error) {
      const code = errorCode(error);
      recording.note(
        uncertain.has(code)
          ? `uncertain: ${operation} had an unknown outcome (${code}); it is not a step`
          : `${operation} failed (${code}); it is not a step`,
      );
      throw error;
    }
    if (args.textId !== undefined && !ocrText) {
      recording.note(
        `text_target_unknown: a ${operation} on text ${String(args.textId)} was not recorded`,
      );
      return result;
    }
    const app =
      target?.app?.bundleId ||
      focus?.app?.bundleId ||
      pre?.app.bundleId ||
      recording.appOf(args.app);
    // A point or text click on a container (not a control) is recorded by its text, else as a point.
    let semantic =
      (typeof args.x === "number" || args.textId !== undefined) &&
      !hasMeaning(target)
        ? target?.relativePoint
          ? {
              window: target.window,
              point: target.relativePoint,
              fragile: true,
            }
          : undefined
        : targetFrom(target);
    if (ocrText && semantic?.role && !semantic.name)
      semantic = { ...semantic, text: ocrText };
    if (ocrText && !semantic?.role)
      semantic = {
        ...(target?.window ? { window: target.window } : {}),
        text: ocrText,
      };
    const secure =
      target?.element?.secure === true || focus?.element?.secure === true;
    const draft: Draft = {
      do: "click",
      app,
      pre,
      targetId: target?.elementId,
    };
    const text = typeof args.text === "string" ? args.text : undefined;
    switch (operation) {
      case "click":
        Object.assign(draft, {
          target: semantic,
          ...(args.button && args.button !== "left"
            ? { button: args.button }
            : {}),
          ...(Number(args.count ?? 1) > 1 ? { count: Number(args.count) } : {}),
          ...(args.key ? { key: args.key } : {}),
        });
        break;
      case "set_value":
      case "type_text":
      case "paste": {
        const where = operation === "set_value" ? semantic : targetFrom(focus);
        // Typing safeguards the agent chose (docs/features/native-actions.md) replay the same way.
        const options = Object.fromEntries(
          ["mode", "overwrite", "disableSubstitutions"]
            .filter((key) => args[key] !== undefined)
            .map((key) => [key, args[key]]),
        );
        Object.assign(draft, {
          do: operation,
          ...(where ? { target: where } : {}),
          ...(secure ? { secret: true } : { rawValue: text, value: text }),
          ...(Object.keys(options).length ? { options } : {}),
        });
        if (operation !== "set_value") {
          draft.targetId = focus?.elementId;
          if (!where)
            recording.note(
              `${operation} had no describable focused element; replay types into whatever is focused then`,
            );
        }
        break;
      }
      case "press_key":
        Object.assign(draft, { do: "press_key", key: args.key });
        break;
      case "secondary_action":
        Object.assign(draft, {
          do: "secondary_action",
          target: semantic,
          action: args.action,
        });
        break;
      case "select_text":
        Object.assign(draft, {
          do: "select_text",
          target: semantic,
          value: text,
          rawValue: undefined,
          selection: {
            ...(args.prefix ? { prefix: args.prefix } : {}),
            ...(args.suffix ? { suffix: args.suffix } : {}),
            ...(args.selection ? { selection: args.selection } : {}),
          },
        });
        break;
      case "scroll":
        Object.assign(draft, {
          do: "scroll",
          target: semantic,
          scroll: { direction: args.direction, amount: args.amount },
        });
        break;
      case "scroll_to": {
        const { mode, vertical, horizontal, pages, direction, strategy } = args;
        Object.assign(draft, {
          do: "scroll_to",
          target: semantic,
          scroll: Object.fromEntries(
            Object.entries({
              mode,
              vertical,
              horizontal,
              pages,
              direction,
              strategy,
            }).filter(([, value]) => value !== undefined),
          ),
        });
        break;
      }
      case "menu_invoke":
        Object.assign(draft, { do: "menu", menuPath: args.path });
        break;
      case "drag":
        Object.assign(draft, {
          do: "drag",
          target: target?.relativePoint
            ? {
                window: target.window,
                point: target.relativePoint,
                fragile: true,
              }
            : undefined,
          to: to?.relativePoint
            ? { window: to.window, point: to.relativePoint, fragile: true }
            : undefined,
        });
        break;
    }
    // select_text's text is the selection, not typed input: keep it literal.
    if (draft.do === "select_text") draft.value = text;
    if (typeof args.summary === "string" && args.summary.trim())
      draft.label = args.summary.trim().slice(0, 200);
    if (targetRequired.has(draft.do) && !draft.target) {
      recording.note(
        `${operation} had no describable target and was not recorded`,
      );
      return result;
    }
    recording.add(draft);
    return result;
  }

  async workflowAction(
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (args.action) {
      case "record": {
        if (this.recording)
          fail(
            "workflow_recording_active",
            `Already recording ${this.recording.name}; stop it first.`,
          );
        const name = checkName(args.name);
        if (!args.overwrite && (await existing(fileFor(name))))
          fail(
            "workflow_exists",
            `Workflow ${name} exists. Pass overwrite: true to replace it when saving.`,
          );
        this.recording = new Recording(
          name,
          {
            description: args.description as string | undefined,
            keepValues: args.keepValues !== false,
            overwrite: args.overwrite === true,
          },
          (input) => this.describe(input),
        );
        return {
          recording: true,
          name,
          directory: workflowDirectory(),
          message:
            "Recording this session's native actions. Observe after each action so expectations can be recorded; call stop() to compile.",
        };
      }
      case "stop": {
        const recording = this.recording;
        if (!recording)
          fail("workflow_not_recording", "Nothing is being recorded.");
        this.recording = undefined;
        const current = recording as Recording;
        if (args.save === false)
          return {
            discarded: true,
            name: current.name,
            steps: current.drafts.length,
          };
        const workflow = finalize(current.name, current.drafts, {
          source: "session",
          description: current.options.description,
          keepValues: current.options.keepValues,
          notes: current.notes,
        });
        if (!workflow.steps.length)
          fail(
            "workflow_empty",
            `No dispatched native action was recorded${current.notes.length ? ` (${current.notes.slice(0, 3).join("; ")})` : ""}; nothing was saved.`,
          );
        const saved = await saveWorkflow(
          workflow,
          current.options.overwrite || args.overwrite === true,
        );
        return {
          name: workflow.name,
          path: saved.path,
          steps: workflow.steps.length,
          params: workflow.params,
          notes: workflow.notes ?? [],
          unverifiedSteps: workflow.steps
            .filter(
              (step) =>
                !step.expect?.conditions?.length && !step.expect?.target,
            )
            .map((step) => step.id),
          source: saved.source,
        };
      }
      case "status": {
        const recording = this.recording;
        return recording
          ? {
              recording: true,
              name: recording.name,
              steps: recording.drafts.length,
              notes: recording.notes.length,
              startedAt: recording.started.toISOString(),
            }
          : { recording: false, directory: workflowDirectory() };
      }
      case "list":
        return {
          directory: workflowDirectory(),
          workflows: await listWorkflows(),
        };
      case "load": {
        if (args.forRun && this.recording)
          fail(
            "workflow_recording_active",
            "A replay while recording would record its own steps; stop the recording first.",
          );
        const loaded = await loadWorkflow(String(args.name));
        return { ...loaded };
      }
      case "save": {
        const workflow = args.workflow as Workflow;
        const saved = await saveWorkflow(workflow, args.overwrite === true);
        return { name: workflow.name, path: saved.path, source: saved.source };
      }
      case "save_cache":
        return saveCache(
          String(args.name),
          String(args.hash),
          (args.updates as { id: number; cache: Cache }[]) ?? [],
        );
      case "delete":
        return deleteWorkflow(String(args.name));
      default:
        return fail(
          "invalid_input",
          `Unknown workflow action ${String(args.action)}`,
        );
    }
  }
}

// MARK: Replay of a saved workflow

export function bindParams(
  workflow: Workflow,
  params: Record<string, unknown> = {},
): Record<string, string> {
  const bound: Record<string, string> = {};
  for (const key of Object.keys(params))
    if (!(key in workflow.params))
      fail(
        "parameter_unknown",
        `Workflow ${workflow.name} has no parameter ${key}`,
      );
  for (const [key, param] of Object.entries(workflow.params)) {
    const value = params[key];
    if (value !== undefined && typeof value !== "string")
      fail("invalid_input", `Parameter ${key} must be a string`);
    if (param.secret) {
      if (value !== undefined)
        fail(
          "invalid_input",
          `Parameter ${key} is a secret; replay never types secrets, the user enters it.`,
        );
      continue;
    }
    const chosen = (value as string | undefined) ?? param.default;
    if (chosen === undefined)
      fail(
        "parameter_missing",
        `Workflow ${workflow.name} needs parameter ${key}: ${param.description}`,
      );
    bound[key] = chosen as string;
  }
  return bound;
}

/** Loads, replays and saves the cache; `call` reaches the workflow store (native or direct). */
export async function runSavedWorkflow(
  native: NativeCall,
  name: string,
  params: Record<string, unknown>,
  options: ReplayOptions & { saveCache?: boolean },
): Promise<ReplayReport & { cache?: Record<string, unknown> }> {
  const loaded = (await native("workflow", {
    action: "load",
    name,
    forRun: true,
  })) as unknown as { workflow: Workflow; hash: string };
  const bound = bindParams(loaded.workflow, params);
  const report = await new Replayer(native, options).run(
    loaded.workflow.steps,
    bound,
    name,
  );
  if (options.saveCache === false || !report.cacheUpdates.length) return report;
  try {
    const cache = await native("workflow", {
      action: "save_cache",
      name,
      hash: loaded.hash,
      updates: report.cacheUpdates,
    });
    return { ...report, cache };
  } catch (error) {
    return { ...report, cache: { saved: false, reason: errorCode(error) } };
  }
}

export function formatReport(report: ReplayReport): string {
  const head = `Workflow ${report.workflow ?? ""} ${report.status}: ${report.completedSteps}/${report.totalSteps} steps in ${report.durationMs} ms.`;
  const resolutions = report.steps
    .map(
      (step) =>
        `  ${step.id}. ${step.summary}${step.resolution ? ` [${step.resolution.strategy}${step.resolution.cache === "hit" ? ", cached" : ""}]` : ""}${step.verified === true ? " ✓" : step.verified === null ? " (unverified)" : ""}`,
    )
    .join("\n");
  const stop = report.stoppedAt
    ? `\nStopped at step ${report.stoppedAt.id} (${report.stoppedAt.summary}): ${report.code} — ${report.message}\n${report.handoff ?? ""}`
    : "";
  return `${head}\n${resolutions}${stop}`;
}

// MARK: Demonstrations

type DemoEvent = {
  kind:
    | "focus"
    | "input"
    | "click"
    | "change"
    | "selection"
    | "menu"
    | "window";
  t: number;
  target?: Described & {
    element?: Described["element"] & { secure?: boolean };
  };
  value?: string;
  secret?: boolean;
  button?: string;
  count?: number;
  relativePoint?: { x: number; y: number };
  path?: string[];
  window?: { title: string };
};
const sameElement = (a?: Described, b?: Described) =>
  Boolean(
    a?.element &&
      b?.element &&
      a.window?.title === b.window?.title &&
      a.element.role === b.element.role &&
      JSON.stringify((a as { indexPath?: number[] }).indexPath) ===
        JSON.stringify((b as { indexPath?: number[] }).indexPath),
  );
const editableRoles = new Set([
  "AXTextField",
  "AXTextArea",
  "AXComboBox",
  "AXSearchField",
]);

/** Turns the user's demonstrated events into workflow drafts (docs/features/workflows.md 35–41). */
export function compileDemonstration(
  name: string,
  app: string,
  events: DemoEvent[],
  options: { description?: string; keepValues?: boolean; notes?: string[] },
): Workflow {
  const drafts: Draft[] = [];
  const notes = [...(options.notes ?? [])];
  let last: { draft: Draft; t: number; event: DemoEvent } | undefined;
  const expect = (condition: WaitCondition) => {
    if (!last) return false;
    const conditions = last.draft.expect?.conditions ?? [];
    if (conditions.length >= 3) return true;
    last.draft.expect = {
      ...(last.draft.expect ?? {}),
      conditions: [...conditions, condition],
    };
    return true;
  };
  for (const [index, event] of events.entries()) {
    const recent = last && event.t - last.t <= 1500;
    switch (event.kind) {
      case "click": {
        const next = events[index + 1];
        // A click that only put the caret in a field the user then typed into adds nothing.
        if (
          editableRoles.has(event.target?.element?.role ?? "") &&
          events
            .slice(index + 1)
            .find((item) => item.kind === "input" || item.kind === "click")
            ?.kind === "input" &&
          sameElement(
            events.slice(index + 1).find((item) => item.kind === "input")
              ?.target,
            event.target,
          )
        )
          break;
        void next;
        let target = targetFrom(
          event.target && {
            ...event.target,
            relativePoint: event.relativePoint,
          },
        );
        if (!target && event.relativePoint)
          target = {
            window: event.target?.window,
            point: event.relativePoint,
            fragile: true,
          };
        if (!target) {
          notes.push(
            `A click at ${event.t} ms had no element in the app and was not recorded.`,
          );
          break;
        }
        const draft: Draft = {
          do: "click",
          app,
          target,
          ...(event.button === "right" ? { button: "right" } : {}),
          ...((event.count ?? 1) > 1 ? { count: event.count } : {}),
          expect: null,
        };
        drafts.push(draft);
        last = { draft, t: event.t, event };
        break;
      }
      case "input": {
        const target = targetFrom(event.target);
        if (!target) break;
        // The same value reported twice (a notification and a later comparison) is one step.
        const previous = events
          .slice(0, index)
          .reverse()
          .find(
            (item) =>
              item.kind === "input" && sameElement(item.target, event.target),
          );
        if (
          previous &&
          previous.value === event.value &&
          previous.secret === event.secret
        )
          break;
        const draft: Draft = {
          do: "set_value",
          app,
          target,
          ...(event.secret
            ? { secret: true }
            : { rawValue: event.value ?? "", value: event.value ?? "" }),
          expect: event.secret
            ? null
            : { conditions: [], target: { value: event.value ?? "" } },
        };
        drafts.push(draft);
        last = { draft, t: event.t, event };
        break;
      }
      case "change": {
        const element = event.target?.element;
        if (
          !recent ||
          !element ||
          event.value === undefined ||
          element.secure
        ) {
          if (!recent)
            notes.push(
              `A change of ${describeTarget(targetFrom(event.target))} at ${event.t} ms had no preceding step and is not an expectation.`,
            );
          break;
        }
        if (last && sameElement(event.target, last.event.target)) {
          last.draft.expect = {
            conditions: last.draft.expect?.conditions ?? [],
            target: { value: event.value },
          };
          break;
        }
        expect({
          kind: "element",
          state: "appears",
          match: {
            role: element.role,
            ...(event.value.length < 3 && element.identifier
              ? { identifier: element.identifier }
              : {}),
            value: event.value,
            exact: true,
          },
        });
        break;
      }
      case "window":
        if (recent && event.window?.title)
          expect({
            kind: "window",
            event: "created",
            title: event.window.title,
            exact: true,
          });
        break;
      case "menu":
        if (event.path?.length) {
          const draft: Draft = {
            do: "menu",
            app,
            menuPath: event.path,
            expect: null,
          };
          drafts.push(draft);
          last = { draft, t: event.t, event };
        }
        break;
      default:
        break;
    }
  }
  return finalize(name, drafts, {
    source: "demonstration",
    description: options.description,
    keepValues: options.keepValues,
    notes,
  });
}

// MARK: cua bindings (js runtime service process)

export const workflowDocumentation =
  "Workflows (docs/features/workflows.md): cua.workflows.record(name, {description?, keepValues?, overwrite?}) records this session's native actions (js and direct tools); observe after each action so expectations are captured; cua.workflows.stop({save?}) compiles a reviewable .workflow.js file (0600) with typed values as parameters; cua.workflows.run(name, params?, {useCache?, stepTimeoutMs?, fromStep?, summary?}) replays it without a model and returns a report (status completed | diverged | uncertain | interrupted | needs_user) that says where to take over; cua.workflows.demonstrate(app, name, {timeoutMs?, summary?}) records the user's own clicks, field values and menu choices (no keystrokes) until they press Done; list(), get(name), remove(name), status().";

export function createWorkflows(
  native: NativeCall,
  emit: (item: { type: "text"; text: string }) => void,
) {
  const call = (action: string, args: Record<string, unknown> = {}) =>
    native("workflow", { action, ...args });
  return {
    async record(
      name: string,
      options: {
        description?: string;
        keepValues?: boolean;
        overwrite?: boolean;
      } = {},
    ) {
      const result = await call("record", { name, ...options });
      emit({ type: "text", text: String(result.message) });
      return result;
    },
    async stop(options: { save?: boolean; overwrite?: boolean } = {}) {
      const result = await call("stop", options);
      if (result.source)
        emit({
          type: "text",
          text: `Saved workflow ${result.name} (${result.steps} steps) to ${result.path}. Review it:\n${String(result.source).split("\nexport default ")[0]}`,
        });
      return result;
    },
    cancel() {
      return call("stop", { save: false });
    },
    status() {
      return call("status");
    },
    async list() {
      return (await call("list")).workflows;
    },
    async get(name: string) {
      const loaded = await call("load", { name });
      return {
        path: loaded.path,
        workflow: loaded.workflow,
        source: loaded.source,
      };
    },
    remove(name: string) {
      return call("delete", { name });
    },
    async run(
      name: string,
      params: Record<string, string> = {},
      options: ReplayOptions & { saveCache?: boolean; emit?: boolean } = {},
    ) {
      const report = await runSavedWorkflow(native, name, params, options);
      if (options.emit !== false)
        emit({ type: "text", text: formatReport(report) });
      return report;
    },
    async demonstrate(
      app: string,
      name: string,
      options: {
        timeoutMs?: number;
        description?: string;
        keepValues?: boolean;
        overwrite?: boolean;
        save?: boolean;
        title?: string;
        explanation?: string;
        summary?: string;
      } = {},
    ) {
      checkName(name);
      const started = await native("demonstration_start", {
        app,
        ...summaryArg(options),
        timeoutMs: options.timeoutMs ?? 600000,
        ...(options.title ? { title: options.title } : {}),
        ...(options.explanation ? { explanation: options.explanation } : {}),
      });
      const id = started.demonstrationId;
      emit({
        type: "text",
        text: `Recording the user's demonstration in ${(started.app as { name?: string }).name ?? app}; waiting for Done (keystrokes are not recorded).`,
      });
      const final = await pollUntil(
        () => native("demonstration_poll", { demonstrationId: id }),
        () => false,
        250,
      );
      const stopped = await native("demonstration_stop", {
        demonstrationId: id,
        cancel: final.state === "cancelled",
      });
      const state = String(stopped.state);
      const events = (stopped.events as DemoEvent[]) ?? [];
      if (state === "cancelled")
        return {
          state,
          steps: 0,
          message: "The user cancelled; nothing was kept.",
        };
      const bundle = (stopped.app as { bundleId?: string }).bundleId || app;
      const workflow = compileDemonstration(name, bundle, events, {
        description: options.description,
        keepValues: options.keepValues,
        notes: (stopped.notes as string[]) ?? [],
      });
      if (state !== "done" || options.save === false || !workflow.steps.length)
        return {
          state,
          saved: false,
          steps: workflow.steps.length,
          workflow,
          events: events.length,
          message:
            state === "done"
              ? workflow.steps.length
                ? "Not saved (save: false)."
                : "The demonstration produced no steps."
              : `The demonstration ended with ${state}; the steps are returned for review and were not saved.`,
        };
      const saved = await call("save", {
        workflow,
        overwrite: options.overwrite === true,
      });
      emit({
        type: "text",
        text: `Saved demonstrated workflow ${name} (${workflow.steps.length} steps) to ${saved.path}.\n${String(saved.source).split("\nexport default ")[0]}`,
      });
      return {
        state,
        saved: true,
        path: saved.path,
        steps: workflow.steps.length,
        params: workflow.params,
        events: events.length,
        source: saved.source,
      };
    },
  };
}

// MARK: MCP tool

export function registerWorkflowTool(
  server: McpServer,
  worker: WorkflowWorker,
) {
  server.registerTool(
    "macos_workflow",
    {
      title: "Record and replay compiled workflows",
      description:
        "record starts capturing this session's native actions (observe after each so expectations are kept); stop compiles them into a reviewable .workflow.js file with typed values as parameters; run replays a saved workflow without a model (fresh target resolution, waits, expectation checks) and returns a report that stops at the first divergence; list, get, delete, status. See docs/features/workflows.md.",
      inputSchema: z.object({
        ...summaryInput,
        action: z.enum([
          "record",
          "stop",
          "cancel",
          "status",
          "list",
          "get",
          "run",
          "delete",
        ]),
        name: z.string().max(64).optional(),
        description: z.string().max(2000).optional(),
        params: z.record(z.string(), z.string()).optional(),
        keepValues: z.boolean().optional(),
        overwrite: z.boolean().optional(),
        useCache: z.boolean().optional(),
        stepTimeoutMs: z.number().int().min(250).max(120000).optional(),
        fromStep: z.number().int().min(1).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx: { mcpReq?: { signal?: AbortSignal } }) => {
      const signal = ctx?.mcpReq?.signal;
      try {
        let data: Record<string, unknown>;
        switch (args.action) {
          case "run":
            data = await runSavedWorkflow(
              (method, input) => worker.request(method, input),
              String(args.name),
              args.params ?? {},
              {
                useCache: args.useCache,
                stepTimeoutMs: args.stepTimeoutMs,
                fromStep: args.fromStep,
                ...summaryArg(args),
                cancelled: () => signal?.aborted === true,
              },
            );
            break;
          case "get":
            data = await worker.workflowAction({
              action: "load",
              name: args.name,
            });
            break;
          case "cancel":
            data = await worker.workflowAction({ action: "stop", save: false });
            break;
          default:
            data = await worker.workflowAction({ ...args });
        }
        return toolResult(
          { ok: true, data },
          args.action === "run"
            ? formatReport(data as unknown as ReplayReport)
            : undefined,
        );
      } catch (error) {
        return toolResult(
          {
            ok: false,
            error: {
              code: errorCode(error),
              message: error instanceof Error ? error.message : String(error),
            },
          },
          undefined,
        );
      }
    },
  );
}
