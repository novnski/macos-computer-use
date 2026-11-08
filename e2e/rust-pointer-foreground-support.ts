import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { frontmostApp } from "./focus-guard.js";
import type {
  Observation,
  Point,
  PointerEvent,
  PointerResult,
  TargetState,
  UserState,
} from "./rust-pointer-foreground-types.js";

type EngineFocusedWindow = {
  frontmostPid?: number;
  focusedWindowId?: number;
};
async function engineFocusedWindow(
  socketPath: string,
): Promise<EngineFocusedWindow> {
  type WireReply = {
    ok: boolean;
    error?: unknown;
    data?: {
      data?: {
        user?: {
          frontmostApp?: { pid?: number };
          focusedWindow?: { windowId?: number };
        };
      };
    };
  };
  const reply = await new Promise<WireReply>((done, reject) => {
    const connection = createConnection(socketPath);
    let text = "";
    connection.setTimeout(8_000, () =>
      connection.destroy(new Error("focus read timed out")),
    );
    connection.on("error", reject);
    connection.on("connect", () =>
      connection.write(
        JSON.stringify({
          op: "call",
          id: randomUUID(),
          trace: { traceId: randomUUID(), spanId: randomUUID() },
          timeout_ms: 7_000,
          session_id: "ptr-fg-baseline-read",
          request: { method: "desktop_read", kind: "topology", limit: 2000 },
        }) + "\n",
      ),
    );
    connection.on("data", (chunk) => {
      text += String(chunk);
      if (text.length > 12_000_000)
        return connection.destroy(new Error("focus read exceeded bound"));
      const newline = text.indexOf("\n");
      if (newline < 0) return;
      connection.end();
      try {
        done(JSON.parse(text.slice(0, newline)) as WireReply);
      } catch (error) {
        reject(error);
      }
    });
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const user = reply.data?.data?.user;
  return {
    frontmostPid: user?.frontmostApp?.pid,
    focusedWindowId: user?.focusedWindow?.windowId,
  };
}

export const distance = (left: Point, right: Point) =>
  Math.hypot(left.x - right.x, left.y - right.y);
export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(25);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}
export const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
export const resultText = (result: {
  content: { type: string; text?: string }[];
}) => result.content.find((item) => item.type === "text")?.text ?? "";

type ForegroundBaseline = { fixture: UserState; engine: EngineFocusedWindow };

export async function readForegroundBaseline(
  socketPath: string,
  readUser: () => Promise<UserState>,
): Promise<ForegroundBaseline> {
  return {
    fixture: await readUser(),
    engine: await engineFocusedWindow(socketPath),
  };
}

export function foregroundBaselineReady({
  fixture,
  engine,
}: ForegroundBaseline): boolean {
  return (
    fixture.active &&
    fixture.secondaryFullScreen &&
    fixture.keyWindow === "User Secondary" &&
    fixture.keyWindowId === fixture.secondaryWindowId &&
    fixture.secondaryWindowId > 0 &&
    engine.frontmostPid === fixture.pid &&
    engine.focusedWindowId === fixture.secondaryWindowId
  );
}

/**
 * Returns the newest observation once the target and window geometry hold still for `settleMs`.
 * Passive reads only: nothing is sent. Its receipt holds counts, IDs and geometry, never titles.
 */
export async function settledObservation<
  T extends {
    elements: { identifier?: string; frame?: unknown }[];
    windows?: Observation["windows"];
  } = Observation,
>(
  artifact: string,
  observe: () => Promise<T>,
  settleMs = 500,
  timeoutMs = 10_000,
  identifier = "rust.pointer.target",
): Promise<T> {
  const geometry = (observation: T) =>
    JSON.stringify({
      target: observation.elements.find(
        (element) => element.identifier === identifier,
      )?.frame,
      windows: observation.windows?.map(({ windowId, bounds, onScreen }) => ({
        windowId,
        bounds,
        onScreen,
      })),
    });
  const started = Date.now();
  let observation = await observe();
  let current = geometry(observation);
  let since = Date.now();
  let samples = 1;
  const changedAtMs: number[] = [];
  while (Date.now() - since < settleMs) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`geometry did not settle: ${samples} ${changedAtMs}`);
    }
    await Bun.sleep(50);
    observation = await observe();
    samples += 1;
    const next = geometry(observation);
    if (next !== current) {
      current = next;
      since = Date.now();
      changedAtMs.push(since - started);
    }
  }
  await writeFile(
    resolve(artifact, "observation-settle.json"),
    `${JSON.stringify({ samples, changedAtMs, settledAfterMs: Date.now() - started, geometry: JSON.parse(current) })}\n`,
  );
  return observation;
}

export async function saveInitialClickEvidence(
  artifact: string,
  initialUser: UserState,
  baseline: ForegroundBaseline,
  clickedResult: PointerResult,
  clickEvents: PointerEvent[],
  readUser: () => Promise<UserState>,
  readTarget: () => Promise<TargetState>,
): Promise<void> {
  await writeFile(
    resolve(artifact, "initial-click-evidence.json"),
    JSON.stringify(
      {
        initialUser,
        baseline,
        clickedResult,
        clickEvents,
        immediateUser: await readUser(),
        immediateTarget: await readTarget(),
      },
      null,
      2,
    ) + "\n",
  );
}

export async function sendOperatorCommand(
  operatorTemp: string,
  operatorPath: string,
  value: Record<string, unknown>,
): Promise<void> {
  await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    `operator command ${String(value.action)}`,
  );
}

export async function restoredUserState(
  label: string,
  readUser: () => Promise<UserState>,
  pointerBefore: Point,
  previousPid: () => number | undefined,
): Promise<UserState> {
  const user = await eventually(
    readUser,
    (state) =>
      state.active &&
      state.keyWindow === "User Secondary" &&
      state.secondaryFullScreen &&
      distance(state.hardwarePointer, pointerBefore) <= 1,
    label,
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === previousPid(),
    `${label} front process`,
  );
  return user;
}

export const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
