// Hands an image the suite already holds to the native reader (crates/mcu-e2e image_readback, via
// `mcu-dev image-held`) and returns what the file declares. One synchronous call per image, with
// the result shape and the errors of the TypeScript comparator it replaces: a TypeError that
// names why the bytes are not one complete PNG, JPEG, GIF or WebP image.
//
// The bytes go through a pipe with their exact length, so they are never written to disk and an
// image of any size a Buffer can hold is read. A short or long read fails the call.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

export type ImageInfo = { mimeType: string; width: number; height: number };
type Answer = ({ ok: true } & ImageInfo) | { ok: false; reason: string };

const reader = resolve(import.meta.dir, "../dist/mcu-dev");

export function validateImage(data: Buffer): ImageInfo {
  const run = spawnSync(reader, ["image-held", String(data.length)], {
    input: data,
    maxBuffer: 1 << 20,
  });
  if (run.status !== 0)
    throw new Error(
      `the image reader did not answer (${run.status ?? run.signal ?? run.error}): ${String(run.stderr ?? "").trim()}`,
    );
  const answer = JSON.parse(String(run.stdout)) as Answer;
  if (!answer.ok)
    throw new TypeError(
      `emitImage expects a complete PNG, JPEG, GIF or WebP image (${answer.reason})`,
    );
  return {
    mimeType: answer.mimeType,
    width: answer.width,
    height: answer.height,
  };
}
