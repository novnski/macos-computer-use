// Fixture setup and the waits around foreground holds. Every wait here only reads; no input is sent
// or re-sent from here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { eventually, resultText } from "./rust-pointer-foreground-support.js";
import type {
  Observation,
  PointerEvent,
  TargetState,
} from "./rust-pointer-foreground-types.js";

/** An interrupted hold reached the target as one press released once, and nothing followed it. */
export const assertOnePress = (ownEvents: PointerEvent[]) =>
  assert.deepEqual(
    ownEvents.map((event) => event.type).filter((type) => type !== "moved"),
    ["left_down", "left_up"],
  );

export function compileForegroundFixtures(
  root: string,
  userBinary: string,
  targetBinary: string,
  injector: string,
) {
  const options = { cwd: root, stdio: "inherit" } as const;
  for (const [source, output] of [
    ["e2e/RustUserWindowFixture.swift", userBinary],
    ["e2e/RustPointerFixture.swift", targetBinary],
  ] as const) {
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
        output,
      ],
      options,
    );
  }
  execFileSync(
    "xcrun",
    ["swiftc", "e2e/ExternalInput.swift", "-o", injector],
    options,
  );
}

export const fixtureInfoPlist = (
  bundle: string,
  name: string,
  executable: string,
) =>
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`;

/**
 * Waits for held input to reach the target while watching the hold's own reply. A refused hold
 * never delivers, so a timeout alone would hide its refusal code. A hold that ends first fails the
 * suite with that reply and is never sent again.
 */
export async function holdReached(
  hold: Promise<Parameters<typeof resultText>[0]>,
  read: () => Promise<TargetState>,
  test: (state: TargetState) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<TargetState> {
  let reply: string | undefined;
  hold.then(
    (value) => {
      reply = resultText(value);
    },
    (error: unknown) => {
      reply = String(error);
    },
  );
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Read after sampling the reply, so an event delivered just before it still counts.
    const ended = reply !== undefined;
    const state = await read();
    if (test(state)) return state;
    if (ended || Date.now() >= deadline) {
      const outcome = ended ? `hold ended first: ${reply}` : "hold still open";
      throw new Error(`${label}: ${outcome}: ${JSON.stringify(state)}`);
    }
    await Bun.sleep(25);
  }
}

/**
 * A client abort rejects at once, yet the engine owns input until the cancelled action has released
 * the button and restored the user's app, window and Space. Input sent before that is refused with
 * action_busy, by design. MCP drops the cancelled reply, so the engine's in-flight count is the
 * passive signal of the end. The receipt keeps how long it stayed open; a hang still fails here.
 */
export async function cancelledActionSettled(
  inFlight: () => Promise<number>,
  label: string,
) {
  const started = Date.now();
  let unsettledReads = 0;
  await eventually(
    async () => {
      const count = await inFlight();
      if (count > 0) unsettledReads += 1;
      return count;
    },
    (count) => count === 0,
    label,
  );
  return { unsettledReads, settledAfterMs: Date.now() - started };
}

/**
 * An observation taken inside the input monitor's quiet period authorizes nothing, so look again
 * once the period ends. Passive and bounded; the unsettled looks stay in the receipt, and a look
 * that never settles is still returned so the hold's refusal reports it.
 */
export async function quietObservation(
  observe: () => Promise<Observation>,
  looks = 4,
) {
  const unsettled: { quietRemainingMs: number; lastSource: string }[] = [];
  for (;;) {
    const observation = await observe();
    const status = observation.intervention;
    if (!status?.requiresRequery || unsettled.length + 1 >= looks) {
      return { observation, unsettled };
    }
    unsettled.push({
      quietRemainingMs: status.quietRemainingMs,
      lastSource: status.lastSource,
    });
    await Bun.sleep(status.quietRemainingMs + 150);
  }
}
