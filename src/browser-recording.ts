import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TabCdpClient } from "./browser-cdp.js";
import type { RawClient } from "./browser-dev.js";
import { passwordRule } from "./browser-privacy.js";
import { artifactDirectory } from "./browser-snapshot.js";
import {
  arrow,
  decodePng,
  fillRect,
  GifWriter,
  type Image,
  overlayColors,
  resize,
  ring,
  text,
  textWidth,
  verifyGif,
} from "./gif.js";

export type RecordedAction = {
  kind: "click" | "drag" | "type" | "key" | "scroll" | "navigate" | "action";
  label: string;
  x?: number;
  y?: number;
  to?: [number, number];
};
type Frame = {
  t: number;
  file: string;
  source: "screencast" | "capture";
  cssWidth: number;
  /** A frame inserted at an action's time repeats the image captured at this time. */
  copiedFromMs?: number;
};

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}
const integer = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
) => {
  const result = value === undefined ? fallback : value;
  if (
    typeof result !== "number" ||
    !Number.isInteger(result) ||
    result < min ||
    result > max
  )
    throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  return result;
};

// Hides the page's activity cursor (injected by the extension) while recording: the overlay draws
// the clicks, and two pointers would be confusing. A constructed sheet is used so a page's CSP
// does not block it; a <style> element is the fallback.
const hideKey = "macos-computer-use-recording";
// The same sheet paints password inputs as solid boxes, so no frame shows their characters.
const recordingRule = `[data-macos-computer-use-cursor]{visibility:hidden!important}${passwordRule}`;
const hideCursor = `(() => { const key = Symbol.for(${JSON.stringify(hideKey)}); if (document[key]) return true; const rule = ${JSON.stringify(recordingRule)}; try { const sheet = new CSSStyleSheet(); sheet.replaceSync(rule); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; document[key] = sheet; } catch { const style = document.createElement("style"); style.textContent = rule; (document.head || document.documentElement).appendChild(style); document[key] = style; } return true; })()`;
const painted = `new Promise((resolve) => { let done = false; const finish = () => { if (!done) { done = true; resolve(true); } }; requestAnimationFrame(() => requestAnimationFrame(finish)); setTimeout(finish, 300); })`;
const showCursor = `(() => { const key = Symbol.for(${JSON.stringify(hideKey)}); const item = document[key]; if (!item) return true; if (item instanceof CSSStyleSheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== item); else item.remove(); delete document[key]; return true; })()`;

const maxFrames = 1200;
const maxFrameBytes = 300 * 1024 * 1024;
const maxOutputBytes = 50 * 1024 * 1024;
/** A time since the recording started on the GIF's 10 ms grid (its delays are centiseconds). */
const tick = (t: number) => Math.round(t / 10) * 10;

/** A CDP screencast of one tab, saved as an animated GIF with action overlays. */
export class TabRecording {
  private session?: {
    id: string;
    state: "running" | "captured" | "interrupted";
    client: TabCdpClient;
    directory: string;
    started: number;
    stopped?: number;
    interval: number;
    maxWidth: number;
    frames: Frame[];
    frameBytes: number;
    actions: (RecordedAction & { t: number })[];
    lastFrame: number;
    capturing: boolean;
    pending: Set<Promise<unknown>>;
    script?: string;
    cursorHidden: boolean;
    limitReached?: string;
    reason?: string;
    timer?: ReturnType<typeof setTimeout>;
    ticker?: ReturnType<typeof setInterval>;
    detach: () => void;
  };
  readonly api;

  constructor(
    private readonly raw: RawClient,
    private readonly run: <T>(action: () => Promise<T>) => Promise<T>,
    private readonly tabId: string,
  ) {
    this.api = {
      start: (options?: {
        maxDurationMs?: number;
        fps?: number;
        maxWidth?: number;
        keepFrames?: boolean;
      }) => this.run(() => this.start(options ?? {})),
      stop: (options?: { keepFrames?: boolean }) =>
        this.run(() => this.stop(options ?? {})),
      status: async () => this.status(),
    };
  }

  get active() {
    return this.session?.state === "running";
  }

  /** Adds an overlay for an action that is about to be dispatched, then captures its effect. */
  record(action: RecordedAction) {
    const session = this.session;
    if (session?.state !== "running") return;
    session.actions.push({
      ...action,
      label: action.label.slice(0, 32),
      t: Date.now() - session.started,
    });
    const timer = setTimeout(() => void this.capture(session), 200);
    timer.unref?.();
  }

  private status() {
    const session = this.session;
    if (!session) return { state: "idle" as const };
    return {
      state: session.state,
      id: session.id,
      elapsedMs: (session.stopped ?? Date.now()) - session.started,
      frames: session.frames.length,
      actions: session.actions.length,
      ...(session.limitReached ? { limitReached: session.limitReached } : {}),
      ...(session.reason ? { reason: session.reason } : {}),
    };
  }

  private async start(options: {
    maxDurationMs?: number;
    fps?: number;
    maxWidth?: number;
  }) {
    const maxDurationMs = integer(
      options.maxDurationMs,
      60000,
      1000,
      300000,
      "maxDurationMs",
    );
    const fps = integer(options.fps, 5, 1, 10, "fps");
    const maxWidth = integer(options.maxWidth, 800, 320, 1600, "maxWidth");
    if (this.session?.state === "running" || this.session?.state === "captured")
      fail(
        "recording_already_running",
        `a recording (${this.session.id}) is active on this tab; call tab.recording.stop()`,
      );
    const client = await this.raw.acquire();
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-tab${this.tabId}-${randomUUID().slice(0, 8)}`;
    const directory = resolve(artifactDirectory("recordings"), id);
    await mkdir(resolve(directory, "frames"), { recursive: true });
    const session: NonNullable<TabRecording["session"]> = {
      id,
      state: "running",
      client,
      directory,
      started: Date.now(),
      interval: 1000 / fps,
      maxWidth,
      frames: [],
      frameBytes: 0,
      actions: [],
      lastFrame: 0,
      capturing: false,
      pending: new Set(),
      cursorHidden: false,
      detach: () => {},
    };
    const off = client.on((event) => {
      if (event.method !== "Page.screencastFrame") return;
      void client
        .send("Page.screencastFrameAck", { sessionId: event.params.sessionId })
        .catch(() => {});
      const metadata = event.params.metadata as { deviceWidth?: number };
      this.store(
        session,
        String(event.params.data ?? ""),
        "screencast",
        Number(metadata?.deviceWidth ?? 0),
      );
    });
    const offClose = client.onClose((reason) => {
      if (session.state !== "running" && session.state !== "captured") return;
      session.state = "interrupted";
      session.reason = reason;
      clearTimeout(session.timer);
      clearInterval(session.ticker);
      void Promise.allSettled(session.pending).then(() =>
        rm(directory, { recursive: true, force: true }),
      );
      session.detach();
    });
    let released = false;
    session.detach = () => {
      off();
      offClose();
      if (!released) {
        released = true;
        void this.raw.release();
      }
    };
    this.session = session;
    try {
      session.script = String(
        (
          await client.send("Page.addScriptToEvaluateOnNewDocument", {
            source: hideCursor,
          })
        ).identifier ?? "",
      );
      const hidden = await client.send("Runtime.evaluate", {
        expression: hideCursor,
        returnByValue: true,
      });
      session.cursorHidden =
        !hidden.exceptionDetails &&
        (hidden.result as { value?: unknown })?.value === true;
      // The screencast's first frame is the last composited one: wait until the sheet (cursor and
      // password inputs) has been painted, or 300 ms in a background tab that paints nothing
      // (docs/features/capture-privacy.md, item 29).
      await client.send("Runtime.evaluate", {
        expression: painted,
        awaitPromise: true,
        returnByValue: true,
      });
      await client.send("Page.startScreencast", {
        format: "png",
        maxWidth,
        maxHeight: Math.round(maxWidth * 2),
        everyNthFrame: 1,
      });
    } catch (error) {
      session.state = "interrupted";
      await this.cleanupPage(session);
      session.detach();
      this.session = undefined;
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    void this.capture(session);
    // Background tabs paint no screencast frames: fill gaps with captured frames.
    session.ticker = setInterval(() => {
      if (Date.now() - session.lastFrame >= session.interval)
        void this.capture(session);
    }, session.interval);
    session.timer = setTimeout(() => {
      session.limitReached = "maxDurationMs";
      void this.halt(session);
    }, maxDurationMs);
    return {
      id,
      startedAt: new Date(session.started).toISOString(),
      maxDurationMs,
      fps,
      maxWidth,
      cursorHidden: session.cursorHidden,
    };
  }

  private store(
    session: NonNullable<TabRecording["session"]>,
    base64: string,
    source: Frame["source"],
    cssWidth: number,
  ) {
    if (session.state !== "running" || !base64) return;
    const now = Date.now();
    // Keep at most the requested rate; a capture after an action is always kept.
    if (
      source === "screencast" &&
      now - session.lastFrame < session.interval * 0.8
    )
      return;
    const data = Buffer.from(base64, "base64");
    if (
      session.frames.length >= maxFrames ||
      session.frameBytes + data.length > maxFrameBytes
    ) {
      session.limitReached =
        session.frames.length >= maxFrames ? "maxFrames" : "maxFrameBytes";
      void this.halt(session);
      return;
    }
    session.lastFrame = now;
    const file = resolve(
      session.directory,
      "frames",
      `${String(session.frames.length).padStart(5, "0")}.png`,
    );
    session.frames.push({ t: now - session.started, file, source, cssWidth });
    session.frameBytes += data.length;
    const write = writeFile(file, data, { mode: 0o600 }).catch(() => {});
    session.pending.add(write);
    void write.finally(() => session.pending.delete(write));
  }

  private async capture(session: NonNullable<TabRecording["session"]>) {
    if (session.state !== "running" || session.capturing) return;
    session.capturing = true;
    try {
      const metrics = await session.client.send("Page.getLayoutMetrics");
      const viewport = metrics.cssVisualViewport as {
        pageX: number;
        pageY: number;
        clientWidth: number;
        clientHeight: number;
      };
      const scale = Math.min(1, session.maxWidth / viewport.clientWidth);
      const shot = await session.client.send("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: viewport.pageX,
          y: viewport.pageY,
          width: viewport.clientWidth,
          height: viewport.clientHeight,
          scale,
        },
      });
      this.store(
        session,
        String(shot.data ?? ""),
        "capture",
        viewport.clientWidth,
      );
    } catch {
      /* A failed fill-in frame is skipped; the close handler covers a lost connection. */
    } finally {
      session.capturing = false;
    }
  }

  private async cleanupPage(session: NonNullable<TabRecording["session"]>) {
    const { client } = session;
    await client.send("Page.stopScreencast").catch(() => {});
    if (session.script)
      await client
        .send("Page.removeScriptToEvaluateOnNewDocument", {
          identifier: session.script,
        })
        .catch(() => {});
    await client
      .send("Runtime.evaluate", { expression: showCursor, returnByValue: true })
      .catch(() => {});
  }

  /** Stops capturing (duration or size limit, or stop()); frames stay until stop() encodes them. */
  private async halt(session: NonNullable<TabRecording["session"]>) {
    if (session.state !== "running") return;
    session.state = "captured";
    session.stopped = Date.now();
    clearTimeout(session.timer);
    clearInterval(session.ticker);
    await this.cleanupPage(session);
    session.detach();
  }

  private async stop(options: { keepFrames?: boolean }) {
    const session = this.session;
    if (!session)
      fail("recording_not_running", "no recording was started on this tab");
    if (session.state === "interrupted") {
      this.session = undefined;
      fail(
        "recording_interrupted",
        `the recording ended early (${session.reason}): computer use was paused or stopped, the browser helper restarted or the tab closed. Its frames were deleted.`,
      );
    }
    try {
      if (session.state === "running") {
        await this.capture(session);
        await this.halt(session);
      }
      await Promise.allSettled(session.pending);
      if (!session.frames.length)
        fail("recording_empty", "no frame was captured; nothing was saved");
      const result = await this.encode(session);
      if (!options.keepFrames)
        await rm(resolve(session.directory, "frames"), {
          recursive: true,
          force: true,
        });
      return result;
    } catch (error) {
      if (!String(error).includes("recording_interrupted"))
        await rm(resolve(session.directory, "frames"), {
          recursive: true,
          force: true,
        }).catch(() => {});
      throw error;
    } finally {
      if (this.session === session) this.session = undefined;
    }
  }

  private async encode(session: NonNullable<TabRecording["session"]>) {
    const duration = (session.stopped ?? Date.now()) - session.started;
    const frames = [...session.frames].sort((a, b) => a.t - b.t);
    // Every action gets a frame inside its overlay window, even if none was captured then.
    const timeline: Frame[] = [...frames];
    for (const action of session.actions) {
      if (
        frames.some(
          (frame) =>
            tick(frame.t) >= tick(action.t) &&
            tick(frame.t) < tick(action.t) + 1200,
        )
      )
        continue;
      const before =
        [...frames].reverse().find((frame) => frame.t <= action.t) ?? frames[0];
      timeline.push({ ...before, t: action.t, copiedFromMs: before.t });
    }
    timeline.sort((a, b) => a.t - b.t);
    const decoded = new Map<string, Image>();
    const load = async (file: string) => {
      let image = decoded.get(file);
      if (!image) {
        image = decodePng(await readFile(file));
        decoded.clear();
        decoded.set(file, image);
      }
      return image;
    };
    const first = await load(timeline[0].file);
    const width = first.width;
    const height = first.height;
    const gif = new GifWriter(width, height);
    let lastDelay = 0;
    let screencast = 0;
    let captured = 0;
    // GIF delays are whole centiseconds, and browsers play a delay under 2 as 100 ms. Each frame
    // starts at its capture time on the 10 ms grid, so the GIF keeps real time. Per-frame delays
    // (each rounded, at least 20 ms, and 100 ms for two frames in the same millisecond) had put it
    // 122 ms ahead within 5 s, and a frame from before a drag played at the drag's time (gate of
    // a5787ea). A frame that follows the previous one within 20 ms starts 20 ms after it, and the
    // next longer gap takes that back. Overlays are drawn by the same start, so the frame playing
    // at an action's time shows it.
    let start = Number.NEGATIVE_INFINITY;
    // Every frame's capture and start time, for recording.json; a frame identical to the one
    // before it is merged into it (shown as part of it, no GIF frame of its own).
    const frameTimes: {
      capturedMs: number;
      startMs: number;
      copiedFromMs?: number;
      merged?: true;
    }[] = [];
    for (const [index, frame] of timeline.entries()) {
      start = Math.max(tick(frame.t), start + 20);
      const next = timeline[index + 1];
      const span = Math.max(tick(next ? next.t : duration), start + 20) - start;
      if (frame.source === "screencast") screencast++;
      else captured++;
      const source = resize(await load(frame.file), width, height);
      const image: Image = {
        width,
        height,
        data: Uint8Array.from(source.data),
      };
      const scale = frame.cssWidth > 0 ? width / frame.cssWidth : 1;
      this.overlay(image, session, start, duration, scale);
      const times = {
        capturedMs: frame.t,
        startMs: start,
        ...(frame.copiedFromMs === undefined
          ? {}
          : { copiedFromMs: frame.copiedFromMs }),
      };
      if (gif.add(image, span)) {
        lastDelay = span;
        frameTimes.push(times);
      } else {
        lastDelay += span;
        gif.extendLast(lastDelay);
        frameTimes.push({ ...times, merged: true });
      }
      if (gif.bytes > maxOutputBytes)
        fail(
          "recording_too_large",
          `the GIF would exceed ${maxOutputBytes / 1024 / 1024} MiB; record a shorter span or a smaller maxWidth`,
        );
    }
    const bytes = gif.finish();
    const path = resolve(session.directory, "recording.gif");
    await writeFile(`${path}.partial`, bytes, { flag: "wx", mode: 0o600 });
    // Verify what is on disk, not the buffer we meant to write.
    const written = await readFile(`${path}.partial`);
    let check: ReturnType<typeof verifyGif>;
    try {
      check = verifyGif(written);
      if (
        check.frames !== gif.frames ||
        check.width !== width ||
        check.height !== height
      )
        throw new Error(
          `expected ${gif.frames} frames at ${width}x${height}, read ${check.frames} at ${check.width}x${check.height}`,
        );
    } catch (error) {
      await rm(`${path}.partial`, { force: true });
      throw new Error(
        `recording_unverified: the written GIF failed verification (${error instanceof Error ? error.message : String(error)}); it was deleted`,
      );
    }
    await rename(`${path}.partial`, path);
    const result = {
      id: session.id,
      path,
      format: "gif" as const,
      bytes: written.length,
      sha256: createHash("sha256").update(written).digest("hex"),
      width,
      height,
      frames: check.frames,
      durationMs: duration,
      actions: session.actions.map(({ t, kind, label, x, y, to }) => ({
        t,
        kind,
        label,
        ...(x !== undefined ? { x, y } : {}),
        ...(to ? { to } : {}),
      })),
      sources: { screencast, capture: captured },
      firstFrameMs: tick(timeline[0].t),
      cursorHidden: session.cursorHidden,
      ...(session.limitReached ? { limitReached: session.limitReached } : {}),
      manifest: resolve(session.directory, "recording.json"),
    };
    await writeFile(
      result.manifest,
      JSON.stringify({ ...result, frameTimes }, null, 2),
      { mode: 0o600 },
    );
    return result;
  }

  /** Click circles, drag arrows, the latest action label and a progress bar. */
  private overlay(
    image: Image,
    session: NonNullable<TabRecording["session"]>,
    t: number,
    duration: number,
    scale: number,
  ) {
    let label: string | undefined;
    for (const action of session.actions) {
      // t is on the GIF's 10 ms grid; the action time is put on it too.
      const age = t - tick(action.t);
      if (age < 0) break;
      if (age < 2000) label = action.label;
      if (age >= 1200) continue;
      if (action.kind === "drag" && action.to && action.x !== undefined)
        arrow(
          image,
          [action.x * scale, (action.y ?? 0) * scale],
          [action.to[0] * scale, action.to[1] * scale],
          overlayColors.click,
        );
      else if (action.x !== undefined && action.y !== undefined) {
        const radius =
          Math.max(10, 14 * scale) + (age < 300 ? (300 - age) / 30 : 0);
        ring(
          image,
          action.x * scale,
          action.y * scale,
          radius,
          3,
          overlayColors.click,
        );
        fillRect(
          image,
          action.x * scale - 2,
          action.y * scale - 2,
          4,
          4,
          overlayColors.click,
        );
      }
    }
    const fontScale = image.width >= 640 ? 2 : 1;
    if (label) {
      const w = textWidth(label, fontScale) + 12;
      const h = 7 * fontScale + 12;
      fillRect(image, 8, 8, w, h, overlayColors.labelBackground, 0.88);
      text(image, label, 14, 14, fontScale, overlayColors.labelText);
    }
    const barHeight = Math.max(4, Math.round(image.height / 120));
    fillRect(
      image,
      0,
      image.height - barHeight,
      image.width,
      barHeight,
      overlayColors.progressTrack,
      0.6,
    );
    fillRect(
      image,
      0,
      image.height - barHeight,
      Math.round((image.width * Math.min(t, duration)) / Math.max(1, duration)),
      barHeight,
      overlayColors.progress,
    );
  }

  /** Stops without saving (runtime shutdown). */
  async dispose() {
    const session = this.session;
    if (!session || session.state === "interrupted") return;
    session.state = "interrupted";
    session.reason = "disposed";
    clearTimeout(session.timer);
    clearInterval(session.ticker);
    await this.cleanupPage(session);
    session.detach();
    await rm(session.directory, { recursive: true, force: true });
  }
}
