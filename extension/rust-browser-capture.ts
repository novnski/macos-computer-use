import type { rustDocumentRuntime } from "./rust-browser-dom";
import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";

type Runtime = Awaited<ReturnType<typeof rustDocumentRuntime>>;
export async function rustBrowserCapture(
  params: Record<string, unknown>,
  context: BrowserContext,
  send: Send,
  main: Runtime,
  selected: Runtime,
): Promise<Reply> {
  if (params.fullPage !== undefined && typeof params.fullPage !== "boolean")
    throw new Refusal("invalid_input");
  let clip = params.clip as
    | { x: number; y: number; width: number; height: number }
    | undefined;
  if (
    clip !== undefined &&
    (!clip ||
      typeof clip !== "object" ||
      Object.keys(clip).some(
        (key) => !["x", "y", "width", "height"].includes(key),
      ) ||
      ![clip.x, clip.y, clip.width, clip.height].every(Number.isFinite) ||
      clip.x < 0 ||
      clip.y < 0 ||
      clip.width <= 0 ||
      clip.height <= 0)
  )
    throw new Refusal("invalid_input");
  if (params.fullPage === true && clip) throw new Refusal("invalid_input");
  if (params.locator) {
    const query = await selected.run("query", {
      plan: params.locator,
      limit: 2,
    });
    if (!query.ok) return query;
    const elements = query.data?.elements as {
      ref: string;
      bounds: { x: number; y: number; width: number; height: number };
    }[];
    if (elements.length !== 1)
      throw new Refusal(
        elements.length ? "strict_mode_violation" : "locator_not_found",
      );
    if (selected.frame.id !== main.frame.id)
      throw new Refusal("frame_capture_requires_main_coordinates");
    const geometry = await main.run("geometry");
    if (!geometry.ok) return geometry;
    const bounds = elements[0].bounds;
    clip = {
      ...bounds,
      x: bounds.x + Number(geometry.data?.scrollX),
      y: bounds.y + Number(geometry.data?.scrollY),
    };
  }
  let changed = "unknown";
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await main.run("geometry", {
      capture: { fullPage: params.fullPage, clip },
    });
    if (!before.ok || !before.data || before.data.truncated)
      throw new Refusal("capture_geometry_incomplete");
    const picture = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: params.fullPage === true || clip !== undefined,
      fromSurface: true,
      clip: {
        x: before.data.captureX,
        y: before.data.captureY,
        width: before.data.width,
        height: before.data.height,
        scale: 1,
      },
    });
    const after = await main.run("geometry", {
      capture: { fullPage: params.fullPage, clip },
    });
    if (
      after.ok &&
      !after.data?.truncated &&
      JSON.stringify(before.data) === JSON.stringify(after.data)
    ) {
      if (
        typeof picture.data !== "string" ||
        picture.data.length > 12 * 1024 * 1024
      )
        throw new Refusal("capture_too_large");
      return {
        ok: true,
        data: { ...before.data, data: picture.data, masked: true },
      };
    }
    changed = after.ok
      ? (Object.keys(before.data ?? {}).find(
          (key) =>
            JSON.stringify(before.data?.[key]) !==
            JSON.stringify(after.data?.[key]),
        ) ?? "unknown")
      : "document_unavailable";
    context.active();
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Refusal(`capture_changed_${changed.toLowerCase()}`);
}
