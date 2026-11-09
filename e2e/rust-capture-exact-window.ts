import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { captureWindow as capture } from "./rust-capture-client.js";
import {
  assertPrivateCapturePixels,
  type CaptureMetadata as Metadata,
} from "./rust-capture-pixels.js";
import type { CaptureFixture } from "./rust-capture-readiness.js";
import {
  type captureRefusal,
  windowNotFound,
} from "./rust-capture-refusals.js";

export async function verifyExactWindowCapture(context: {
  connection: Client;
  overlap: CaptureFixture;
  probe: string;
  privateDirectory: string;
  artifact: string;
  refusal: ReturnType<typeof captureRefusal>;
}) {
  const { connection, overlap, probe, privateDirectory, artifact, refusal } =
    context;
  assert.ok(overlap.windowId > 0 && overlap.overlappingWindowId > 0);
  assert.equal(overlap.accessibleWindowCount, 1);
  // The exposed AX window has its own native window number. Same-frame geometry cannot
  // prevent its exact-ID capture or authorize the unexposed sibling's pixels.
  const exposedCapture = await capture(
    connection,
    String(overlap.process.pid),
    overlap.windowId,
  );
  const exposedText = exposedCapture.content.find(
    (item) => item.type === "text",
  );
  assert.equal(
    exposedCapture.isError,
    false,
    JSON.stringify(exposedCapture.content),
  );
  assert.ok(exposedText?.type === "text");
  const exposedMetadata = JSON.parse(exposedText.text) as Metadata;
  assert.equal(exposedMetadata.app.pid, overlap.process.pid);
  assert.equal(exposedMetadata.windowId, overlap.windowId);
  assert.equal(exposedMetadata.redactions, 1);
  const exposedImage = exposedCapture.content.find(
    (item) => item.type === "image",
  );
  assert.ok(exposedImage?.type === "image");
  const overlapProof = resolve(artifact, "exact-window-overlap");
  const overlapPrivate = resolve(privateDirectory, "exact-window-overlap");
  await mkdir(overlapProof, { recursive: true });
  await mkdir(overlapPrivate, { recursive: true });
  await assertPrivateCapturePixels(
    probe,
    overlapPrivate,
    overlapProof,
    exposedMetadata,
    Buffer.from(exposedImage.data, "base64"),
  );
  refusal(
    await capture(
      connection,
      String(overlap.process.pid),
      overlap.overlappingWindowId,
    ),
    windowNotFound,
  );
  return {
    windowIds: [overlap.windowId, overlap.overlappingWindowId],
    accessibleWindowCount: overlap.accessibleWindowCount,
    outcome: "exposed_exact_id_redacted_unexposed_id_refused",
    exposed: exposedMetadata,
    pixels: resolve(overlapProof, "pixels.json"),
  };
}
