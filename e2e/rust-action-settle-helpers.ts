// Shared shapes and condition polling for the RM-039B native-fixture suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { signForTests } from "./sign.js";

export type KeyEvent = { kind: string; keyCode: number };
export type PointerEvent = { kind: string; type?: string; sourcePid?: number };
export type KeyState = {
  pid: number;
  active: boolean;
  focus: string;
  events: KeyEvent[];
  pendingGeneration: number;
  settledGeneration: number;
};
export type PointerState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
  pendingGeneration: number;
  settledGeneration: number;
};
export type Element = {
  id: string;
  depth?: number;
  parentId?: string;
  role?: string;
  subrole?: string;
  identifier?: string;
  text?: string;
  title?: string;
  value?: string;
  description?: string;
  secure?: boolean;
  modal?: boolean;
  settable?: boolean;
  actions?: string[];
  selectedTextRange?: { location: number; length: number };
  enabled?: boolean;
  focused?: boolean;
  childCount?: number;
  frame?: { x: number; y: number; width: number; height: number };
};
export type Observation = {
  observationId: string;
  intervention: {
    available: boolean;
    generation: string;
    lastSource: string;
    requiresRequery: boolean;
  };
  elements: Element[];
};
export type ActionResult = {
  dispatched: boolean;
  requiresObservation: boolean;
  observationId?: string;
  elements?: Element[];
  effect?: { kind: string; settled?: boolean; settleMs?: number };
  postReadError?: string;
};
export type ToolResponse = {
  isError?: boolean;
  content: { type: string; text?: string }[];
};
export type TraceEvent = {
  event: string;
  traceId?: string;
  spanId?: string;
  fields?: {
    operation?: string;
    outcome?: string;
    errorCode?: string;
    durationMs?: number;
  };
};

export const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
export const resultText = (result: ToolResponse) =>
  result.content.find((item) => item.type === "text")?.text ?? "";
export function requireUnchangedNoAuthority(
  response: ToolResponse,
): ActionResult {
  const text = resultText(response);
  assert.equal(response.isError, false, text);
  const result = JSON.parse(text) as ActionResult;
  assert.equal(result.dispatched, true);
  assert.equal(result.requiresObservation, true);
  assert.equal(result.observationId, undefined);
  assert.equal(result.elements, undefined);
  assert.equal(result.effect?.kind, "unchanged");
  assert.equal(result.effect?.settled, false);
  assert.equal(result.postReadError, undefined);
  return result;
}
export const statusText = (
  elements: Element[] | undefined,
  identifier: string,
) => {
  const element = elements?.find((item) => item.identifier === identifier);
  return (
    element?.text ?? element?.value ?? element?.title ?? element?.description
  );
};
export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(20);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}

/** Retry only the Launch Services discovery race for a newly launched fixture. */
export async function observeWhenAvailable(
  observe: () => Promise<Observation>,
  ready: (observation: Observation) => boolean,
  label: string,
  timeoutMs = 8_000,
): Promise<Observation> {
  const deadline = Date.now() + timeoutMs;
  let last = "not observed";
  while (Date.now() < deadline) {
    try {
      const observation = await observe();
      if (ready(observation)) return observation;
      last = JSON.stringify(observation.intervention);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/^rust_observe_failed: application_not_found:/.test(message))
        throw error;
      last = message;
    }
    await Bun.sleep(20);
  }
  throw new Error(`${label}: ${last}`);
}
export const keyDelivery = (events: KeyEvent[]) =>
  events.filter((event) => event.keyCode === 53).map((event) => event.kind);

const successorFields = [
  "id",
  "depth",
  "parentId",
  "role",
  "subrole",
  "title",
  "text",
  "value",
  "secure",
  "modal",
  "settable",
  "actions",
  "selectedTextRange",
  "description",
  "identifier",
  "enabled",
  "focused",
  "childCount",
  "frame",
] as const;
const secureTextFields = new Set(["title", "text", "value", "description"]);
const safeSuccessorRow = (element: Element) =>
  Object.fromEntries(
    successorFields.flatMap((field) => {
      const value = element[field];
      if (value === undefined) return [];
      return [
        [
          field,
          element.secure && secureTextFields.has(field) ? "[REDACTED]" : value,
        ],
      ];
    }),
  );

/** Preserve only native-fixture AX rows; redact all secure-field text while naming changed fields. */
export function describeSuccessorRows(
  before: Element[],
  successor: Element[],
  effect?: ActionResult["effect"],
) {
  const beforeById = new Map(before.map((element) => [element.id, element]));
  const afterById = new Map(successor.map((element) => [element.id, element]));
  const changedRows = [
    ...new Set([...beforeById.keys(), ...afterById.keys()]),
  ].flatMap((id) => {
    const left = beforeById.get(id);
    const right = afterById.get(id);
    const changedFields = successorFields.filter(
      (field) =>
        JSON.stringify(left?.[field]) !== JSON.stringify(right?.[field]),
    );
    return changedFields.length === 0
      ? []
      : [
          {
            id,
            changedFields,
            before: left ? safeSuccessorRow(left) : null,
            successor: right ? safeSuccessorRow(right) : null,
          },
        ];
  });
  return {
    effect,
    beforeRows: before.map(safeSuccessorRow),
    successorRows: successor.map(safeSuccessorRow),
    changedRows,
  };
}

export async function assertPointerReplayQuiet(
  read: () => Promise<PointerState>,
  sourcePid: number,
  quietMs = 250,
): Promise<PointerState> {
  assert.ok(sourcePid > 0);
  let state = await read();
  const deadline = performance.now() + quietMs;
  for (;;) {
    assert.equal(
      state.pendingGeneration,
      1,
      "stale replay scheduled no successor",
    );
    assert.equal(
      state.settledGeneration,
      1,
      "stale replay changed no successor",
    );
    const ownDelivery = state.events
      .filter(
        (event) =>
          event.kind === "window_event" && event.sourcePid === sourcePid,
      )
      .map((event) => event.type);
    assert.deepEqual(
      ownDelivery,
      ["left_down", "left_up"],
      "stale replay sent no second physical event",
    );
    const remaining = deadline - performance.now();
    if (remaining <= 0) return state;
    await Bun.sleep(Math.min(20, remaining));
    state = await read();
  }
}

export async function prepareSettlementBinaries(paths: {
  root: string;
  keyDirectory: string;
  keyBundle: string;
  pointerDirectory: string;
  pointerBundle: string;
  injector: string;
}): Promise<void> {
  for (const [directory, source, executable, bundleId, name] of [
    [
      paths.keyDirectory,
      "e2e/RustKeyFixture.swift",
      "key-fixture",
      paths.keyBundle,
      "Rust Key Settle Fixture",
    ],
    [
      paths.pointerDirectory,
      "e2e/RustPointerFixture.swift",
      "pointer-fixture",
      paths.pointerBundle,
      "Rust Pointer Settle Fixture",
    ],
  ]) {
    await mkdir(resolve(directory, "Contents/MacOS"), { recursive: true });
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-framework",
        "AppKit",
        source,
        "-o",
        resolve(directory, `Contents/MacOS/${executable}`),
      ],
      { cwd: paths.root, stdio: "inherit" },
    );
    await writeFile(
      resolve(directory, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    signForTests(directory);
  }
  execFileSync(
    "xcrun",
    ["swiftc", "e2e/ExternalInput.swift", "-o", paths.injector],
    {
      cwd: paths.root,
      stdio: "inherit",
    },
  );
}
