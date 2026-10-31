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
  if (params.locator || params.ref) {
    let ref = params.ref;
    if (params.locator) {
      const query = await selected.run("query", {
        plan: params.locator,
        limit: 2,
      });
      if (!query.ok) return query;
      const rows = query.data?.elements as { ref: string }[];
      if (rows.length !== 1)
        throw new Refusal(
          rows.length ? "strict_mode_violation" : "locator_not_found",
        );
      ref = rows[0].ref;
    }
    if (typeof ref !== "string") throw new Refusal("stale_ref");
    const scroll = await selected.run("scroll", { ref });
    if (!scroll.ok) return scroll;
    const inspected = await selected.run("inspect", {
      ref,
      method: "boundingBox",
    });
    if (!inspected.ok) return inspected;
    const bounds = inspected.data?.value as {
      x: number;
      y: number;
      width: number;
      height: number;
    } | null;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0)
      throw new Refusal("element_not_visible");
    const offset = await selected.offset(),
      geometry = await main.run("geometry");
    if (!geometry.ok) return geometry;
    clip = {
      ...bounds,
      x: bounds.x + offset.x + Number(geometry.data?.scrollX),
      y: bounds.y + offset.y + Number(geometry.data?.scrollY),
    };
  }
  let changed = "unknown";
  for (let attempt = 0; attempt < 3; attempt++) {
    const frameBefore =
      selected.frame.id !== main.frame.id
        ? await selected.run("geometry")
        : undefined;
    const offsetBefore = frameBefore ? await selected.offset() : undefined;
    if (frameBefore && (!frameBefore.ok || frameBefore.data?.truncated))
      throw new Refusal("capture_geometry_incomplete");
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
    const frameAfter = frameBefore ? await selected.run("geometry") : undefined;
    const offsetAfter = frameBefore ? await selected.offset() : undefined;
    const after = await main.run("geometry", {
      capture: { fullPage: params.fullPage, clip },
    });
    if (
      after.ok &&
      !after.data?.truncated &&
      JSON.stringify(before.data) === JSON.stringify(after.data) &&
      JSON.stringify(frameBefore) === JSON.stringify(frameAfter) &&
      JSON.stringify(offsetBefore) === JSON.stringify(offsetAfter)
    ) {
      if (
        typeof picture.data !== "string" ||
        picture.data.length > 12 * 1024 * 1024
      )
        throw new Refusal("capture_too_large");
      const geometry = { ...before.data };
      if (frameBefore?.data && offsetBefore?.outer) {
        const dx = Number(before.data.scrollX) - Number(before.data.captureX),
          dy = Number(before.data.scrollY) - Number(before.data.captureY);
        const mainMasks = offsetBefore.layers.flatMap((layer) =>
          (
            layer.geometry.masks as {
              x: number;
              y: number;
              width: number;
              height: number;
            }[]
          )
            .filter(
              (mask) =>
                ![
                  mask.x - layer.child.x,
                  mask.y - layer.child.y,
                  mask.width - layer.child.width,
                  mask.height - layer.child.height,
                ].every((value) => Math.abs(value) < 0.5),
            )
            .map((mask) => ({
              ...mask,
              x: mask.x + layer.x + dx,
              y: mask.y + layer.y + dy,
            })),
        );
        const childMasks = (
          frameBefore.data.masks as {
            x: number;
            y: number;
            width: number;
            height: number;
          }[]
        ).map((mask) => ({
          ...mask,
          x: mask.x + offsetBefore.x + dx,
          y: mask.y + offsetBefore.y + dy,
        }));
        geometry.masks = [...mainMasks, ...childMasks];
      }
      return {
        ok: true,
        data: { ...geometry, data: picture.data, masked: true },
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
