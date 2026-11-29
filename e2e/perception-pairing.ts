// Public-product pairing checks against the AppKit fixture, run inside the VM suite.
import { validateImage } from "./image-validate.js";
import type { ImageMeta, Observation, Session } from "./perception-support.js";

type FixtureState = {
  pid: number;
  clicks: number;
  animating?: boolean;
  animationFrame?: number;
  text?: string;
  richText?: string;
  slider?: number;
  stepper?: number;
  scrollX?: number;
  scrollY?: number;
  events?: unknown[];
};

type RecoveryObservation = Observation & {
  app: { pid: number; bundleId?: string };
  intervention: {
    available: boolean;
    generation: string;
    requiresRequery: boolean;
  };
  truncatedByTime?: boolean;
  appUnresponsive?: unknown;
};

function fixtureSignature(value: FixtureState) {
  return JSON.stringify({
    pid: value.pid,
    clicks: value.clicks,
    text: value.text,
    richText: value.richText,
    slider: value.slider,
    stepper: value.stepper,
    scrollX: value.scrollX,
    scrollY: value.scrollY,
    animating: value.animating,
    animationFrame: value.animationFrame,
    events: value.events,
  });
}

export async function pairingEvidence(context: {
  session: Session;
  app: string;
  fixtureState: () => Promise<FixtureState>;
  command: (value: string) => Promise<void>;
  until: typeof import("./perception.js").until;
  ok: typeof import("./perception.js").ok;
  fails: typeof import("./perception.js").fails;
  check: typeof import("./perception.js").check;
  imageOf: typeof import("./perception.js").imageOf;
}) {
  const { session, app, fixtureState, command, until, fails, check, imageOf } =
    context;
  const fixtureBefore = await fixtureState();
  const first = await session.call("macos_observe", {
    app,
    includeScreenshot: true,
    format: "json",
  });
  const calls: Record<string, unknown>[] = [
    {
      call: "initial_pair",
      ms: first.ms,
      isError: first.isError,
      error: first.structured?.error,
      images: first.content.filter((item) => item.type === "image").length,
    },
  ];
  let stable = first;
  let attempts = 1;
  if (first.isError) {
    const firstError = first.structured?.error as
      | {
          code?: string;
          message?: string;
          details?: { outcome?: string; replay?: boolean };
        }
      | undefined;
    check(
      "a changed first pair is refused without pixels",
      firstError?.code === "observation_changed" &&
        firstError.details?.outcome === "refused" &&
        firstError.details?.replay === false &&
        !first.content.some((item) => item.type === "image"),
      calls[0],
    );
    const observed = await session.call("macos_observe", {
      app,
      format: "json",
    });
    calls.push({
      call: "observe_1",
      ms: observed.ms,
      isError: observed.isError,
      error: observed.structured?.error,
    });
    check("first fresh plain observation succeeds", !observed.isError, {
      calls,
    });
    const before = observed.structured?.data as unknown as RecoveryObservation;
    const windowId = before.windows[0]?.windowId;
    check(
      "recovery observes the same fixture and its unique window",
      before.app.pid === fixtureBefore.pid &&
        before.app.bundleId === app &&
        before.windows.length === 1 &&
        !!windowId &&
        !before.truncated &&
        !before.truncatedByTime &&
        !before.appUnresponsive &&
        before.intervention.available &&
        !before.intervention.requiresRequery,
      {
        pidMatches: before.app.pid === fixtureBefore.pid,
        windows: before.windows.length,
        truncated: before.truncated,
        intervention: before.intervention,
      },
    );
    if (!windowId) throw new Error("Recovery window unavailable");
    const repeated = await session.call("macos_observe", {
      app,
      windowId,
      format: "json",
    });
    calls.push({
      call: "observe_2",
      ms: repeated.ms,
      isError: repeated.isError,
      error: repeated.structured?.error,
    });
    check("second fresh plain observation succeeds", !repeated.isError, {
      calls,
    });
    const after = repeated.structured?.data as unknown as RecoveryObservation;
    const fixtureUnchanged =
      fixtureSignature(fixtureBefore) ===
      fixtureSignature(await fixtureState());
    check(
      "two complete fresh fixture observations agree before a new capture",
      after.app.pid === before.app.pid &&
        after.app.bundleId === before.app.bundleId &&
        !after.truncated &&
        !after.truncatedByTime &&
        !after.appUnresponsive &&
        after.intervention.available &&
        !after.intervention.requiresRequery &&
        after.intervention.generation === before.intervention.generation &&
        JSON.stringify(after.windows) === JSON.stringify(before.windows) &&
        JSON.stringify(after.elements) === JSON.stringify(before.elements) &&
        fixtureUnchanged,
      {
        observeMs: [observed.ms, repeated.ms],
        fixtureUnchanged,
        elementCounts: [before.elements.length, after.elements.length],
      },
    );
    stable = await session.call("macos_observe", {
      app,
      windowId,
      includeScreenshot: true,
      format: "json",
    });
    calls.push({
      call: "fresh_pair",
      ms: stable.ms,
      isError: stable.isError,
      error: stable.structured?.error,
      images: stable.content.filter((item) => item.type === "image").length,
    });
    attempts = 2;
    check(
      "one fresh pair after the two observations succeeds",
      !stable.isError,
      { attempts, calls },
    );
  }
  const data = stable.structured?.data as unknown as Observation & {
    screenshot?: ImageMeta;
  };
  const picture = validateImage(imageOf(stable).bytes);
  const button = data.elements.find(
    (element) => element.role === "AXButton" && element.title === "Increment",
  );
  check(
    "stable paired native image has the fixture window, image geometry and button",
    !!button &&
      !!data.observationId &&
      !!data.screenshot &&
      data.windows.some(
        (window) => window.windowId === data.screenshot?.windowId,
      ) &&
      data.screenshot.pixelWidth === picture.width &&
      data.screenshot.pixelHeight === picture.height,
    { picture, screenshot: data.screenshot, button: !!button, attempts, calls },
  );
  if (!button) throw new Error("Fixture Increment button was absent");
  const clicks = (await fixtureState()).clicks;
  await command("animate title");
  const changed = await (async () => {
    try {
      await until(
        fixtureState,
        (state) => state.animating === true && (state.animationFrame ?? 0) > 0,
        "fixture window title is changing",
      );
      return await session.call("macos_observe", {
        app,
        includeScreenshot: true,
      });
    } finally {
      await command("animate off");
      await until(
        fixtureState,
        (state) => state.animating === false,
        "fixture animation stopped",
      );
    }
  })();
  // docs/features/tool-loop-verification.md 11p: while the window changes, the observe answers
  // with the tree alone and screenshotSkipped observation_changed. No pixels are published.
  const skipped = changed.structured?.data?.screenshotSkipped as
    | { code?: string }
    | undefined;
  check(
    "a changing window title skips the screenshot without publishing pixels",
    !changed.isError &&
      skipped?.code === "observation_changed" &&
      !changed.content.some((item) => item.type === "image"),
    {
      error: changed.structured?.error,
      screenshotSkipped: skipped,
      imageCount: changed.content.filter((item) => item.type === "image")
        .length,
    },
  );
  const stale = await fails(session, "macos_click", {
    observationId: data.observationId,
    elementId: button.elementId,
  });
  check(
    "a refused pair retires earlier authority without clicking the fixture",
    stale.code === "stale_observation" &&
      (await fixtureState()).clicks === clicks,
    { stale, clicksBefore: clicks, clicksAfter: (await fixtureState()).clicks },
  );
}
