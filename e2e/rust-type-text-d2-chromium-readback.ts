// Private CDP and AX proof for the explicit Chromium background-key scenario.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Element,
  eventually,
  type Observation,
  type TypeResult,
} from "./rust-type-text-d2-core.js";
import { safeTypeMetadata } from "./rust-type-text-d2-progress.js";

type DomEvent = {
  type: string;
  id: string;
  trusted: boolean;
  focused: string;
  hasFocus: boolean;
  inputType: string;
  dataUnits: number;
  code: string;
};
export type PageState = {
  one: string;
  multi: string;
  edit: string;
  active: string;
  hasFocus: boolean;
  events: DomEvent[];
  oneSelection: { start: number; end: number };
  multiSelection: { start: number; end: number };
};

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export async function captureChromeBackgroundKeysReadback(input: {
  evaluateState: () => Promise<PageState>;
  observeFresh: () => Promise<Observation>;
  target: Element;
  text: string;
  result: TypeResult;
  chromePid: number;
  privateDirectory: string;
}) {
  const {
    evaluateState,
    observeFresh,
    target,
    text,
    result,
    chromePid,
    privateDirectory,
  } = input;
  let state: PageState | undefined;
  try {
    state = await eventually(
      async () => (state = await evaluateState()),
      (value) => value.one === text,
      "Chrome background DOM did not settle",
      2_000,
    );
  } catch {
    state = await evaluateState().catch(() => state);
  }
  const fresh = await observeFresh().catch(() => undefined);
  const freshTarget = fresh?.elements.find((item) =>
    [item.title, item.description].includes("Chromium one-line input"),
  );
  const oneEvents = state?.events.filter((event) => event.id === "one") ?? [];
  const eventCount = (type: string) =>
    oneEvents.filter((event) => event.type === type && event.trusted).length;
  const safe = {
    progress: safeTypeMetadata(result),
    keyRouteBackground: result.keyRoute?.route === "background_event",
    syntheticFocus:
      typeof result.keyRoute?.syntheticFocus === "boolean"
        ? result.keyRoute.syntheticFocus
        : null,
    domAvailable: state !== undefined,
    domValueUtf16Units: state ? Math.min(state.one.length, 100_000) : null,
    domExactValueMatch: state ? state.one === text : null,
    domSelectionMatch: state
      ? state.oneSelection.start === text.length &&
        state.oneSelection.end === text.length
      : null,
    domActiveInput: state ? state.active === "one" : null,
    domHasFocus: state?.hasFocus ?? null,
    trustedBeforeInput: eventCount("beforeinput"),
    trustedInput: eventCount("input"),
    trustedKeyDown: eventCount("keydown"),
    trustedKeyUp: eventCount("keyup"),
    freshAxAvailable: fresh !== undefined,
    freshAxAppSamePid: fresh ? fresh.app.pid === chromePid : null,
    freshAxAppActive: fresh?.app.active ?? null,
    freshAxTargetFound: freshTarget !== undefined,
    freshAxSameStableId: freshTarget ? freshTarget.id === target.id : null,
    freshAxFocused: freshTarget?.focused ?? null,
    freshAxValueUtf16Units:
      typeof freshTarget?.value === "string"
        ? Math.min(freshTarget.value.length, 100_000)
        : null,
    freshAxRole: ["AXTextField", "AXTextArea", "AXWebArea"].includes(
      freshTarget?.role ?? "",
    )
      ? (freshTarget?.role ?? "[other]")
      : "[other]",
    freshAxValueHashMatch:
      typeof freshTarget?.value === "string"
        ? sha256(freshTarget.value) === sha256(text)
        : null,
    freshAxSelectionMatch: freshTarget?.selectedTextRange
      ? freshTarget.selectedTextRange.location === text.length &&
        freshTarget.selectedTextRange.length === 0
      : null,
    freshAxInterventionAvailable: fresh?.intervention?.available ?? null,
    freshAxInterventionRequiresRequery:
      fresh?.intervention?.requiresRequery ?? null,
    freshAxInterventionQuietRemainingMs:
      typeof fresh?.intervention?.quietRemainingMs === "number" &&
      Number.isSafeInteger(fresh.intervention.quietRemainingMs) &&
      fresh.intervention.quietRemainingMs >= 0 &&
      fresh.intervention.quietRemainingMs <= 10_000
        ? fresh.intervention.quietRemainingMs
        : null,
    freshAxInterventionSource: [
      "none",
      "external_process",
      "hardware_or_system",
      "monitor_gap",
    ].includes(fresh?.intervention?.lastSource ?? "")
      ? (fresh?.intervention?.lastSource ?? "[other]")
      : "[other]",
  };
  await writeFile(
    resolve(privateDirectory, "chromium-background-keys-readback.json"),
    `${JSON.stringify({
      fixture: state
        ? {
            one: state.one.slice(0, 128),
            oneSelection: state.oneSelection,
            active: state.active,
            hasFocus: state.hasFocus,
            events: state.events.slice(-500),
          }
        : null,
      freshAxTargetValueSha256:
        typeof freshTarget?.value === "string"
          ? sha256(freshTarget.value)
          : null,
      diagnostic: safe,
    })}\n`,
    { mode: 0o600 },
  );
  return { state, fresh, oneEvents, safe };
}
