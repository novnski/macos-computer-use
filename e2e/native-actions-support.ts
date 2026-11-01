import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
export const domain = "dev.novnski.macos-computer-use.fixture.native-actions";
export type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  focused?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
};
export type Observation = { observationId: string; elements: Element[] };
export type FixtureEvent = Record<string, unknown> & {
  kind: string;
  active: boolean;
  t: number;
};
export type FixtureState = {
  pid: number;
  role: string;
  active: boolean;
  events: FixtureEvent[];
  alertShown: boolean;
  formWindow?: boolean;
  detailsSheet?: boolean;
  row?: string[];
  replacer?: boolean;
  replaced?: boolean;
  follow: string;
  explicit: string;
  field: string;
  prefilled: string;
  canvasKeys: string;
  secureUnchanged: boolean;
  checkbox?: boolean;
  followFlags: Record<string, boolean>;
  explicitFlags: Record<string, boolean>;
  freshViewFlags: Record<string, boolean>;
  spellChecker: Record<string, boolean>;
  web: { ta?: string; ce?: string; hovered?: boolean; focused?: string };
  focus?: string;
  mainWindowNumber?: number;
  coverWindowNumber?: number;
};
export type Reply = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!matches(value)) {
    if (Date.now() > end)
      throw new Error(
        `Timed out: ${label}: ${JSON.stringify(value).slice(0, 2000)}`,
      );
    await Bun.sleep(50);
    value = await read();
  }
  return value;
}
export function deleteFixtureDomain() {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
  } catch {}
}
export function find(o: Observation, label: string, role?: string) {
  const found = o.elements.find(
    (item) =>
      (item.description === label || item.title === label) &&
      (role === undefined || item.role === role),
  );
  assert.ok(found, `missing ${label}`);
  return found;
}
export const center = (item: Element) => {
  assert.ok(item.bounds, `no bounds for ${item.description || item.title}`);
  return {
    x: item.bounds.x + item.bounds.width / 2,
    y: item.bounds.y + item.bounds.height / 2,
  };
};
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
export const probeText = '"Hi" -- teh zqx ';
export function classify(text: string | undefined) {
  const value = text ?? "";
  return {
    smartQuotes: /[“”]/.test(value),
    dash: /[—–]/.test(value),
    autocorrect: /\bthe\b/.test(value) && !/\bteh\b/.test(value),
    replacement: value.includes("zebra quartz"),
  };
}
export const fieldValue = (s: FixtureState, field: string) =>
  field === "follow"
    ? s.follow
    : field === "explicit"
      ? s.explicit
      : field === "field"
        ? s.field
        : field === "web-ta"
          ? s.web.ta
          : s.web.ce;
