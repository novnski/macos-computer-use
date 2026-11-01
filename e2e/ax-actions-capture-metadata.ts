// Unwrap the real MCP image result while retaining its content and geometry assertions.
import assert from "node:assert/strict";
import type { Reply } from "./ax-actions.js";

export type CaptureMetadata = {
  captureId: string;
  pixelWidth: number;
  pixelHeight: number;
  bounds: { x: number; y: number; width: number; height: number };
};
export function captureMetadata(reply: Reply): CaptureMetadata {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  let data: unknown = reply.data;
  if (typeof reply.data?.captureId !== "string") {
    const content = reply.data?.content as
      | { type: string; text?: string; data?: string; mimeType?: string }[]
      | undefined;
    assert(content, "screenshot contains MCP content");
    assert(
      content.some((item) => item.type === "image" && item.data),
      "screenshot contains image bytes",
    );
    const text = content.find((item) => item.type === "text")?.text;
    assert(text, "screenshot contains text metadata");
    const envelope = JSON.parse(text) as { ok?: boolean; data?: unknown };
    assert.equal(
      envelope.ok,
      true,
      "screenshot metadata envelope is successful",
    );
    data = envelope.data;
  }
  assert(data && typeof data === "object", "screenshot metadata is an object");
  const shot = data as CaptureMetadata;
  assert.match(shot.captureId, /^[0-9a-f-]{36}$/);
  assert(Number.isFinite(shot.pixelWidth) && shot.pixelWidth > 0);
  assert(Number.isFinite(shot.pixelHeight) && shot.pixelHeight > 0);
  assert(
    shot.bounds &&
      Number.isFinite(shot.bounds.x) &&
      Number.isFinite(shot.bounds.y),
  );
  assert(Number.isFinite(shot.bounds.width) && shot.bounds.width > 0);
  assert(Number.isFinite(shot.bounds.height) && shot.bounds.height > 0);
  return shot;
}
