// Native-image assertions shared by the VM-only rust-capture suite. This helper never launches
// apps or synthesizes pixels: PixelProbe reads the actual ScreenCaptureKit PNG returned by MCP.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

type Box = { x: number; y: number; width: number; height: number };
export type CaptureMetadata = {
  app: { pid: number };
  windowId: number;
  frame: Box;
  pixelWidth: number;
  pixelHeight: number;
  pixelsPerPoint: number;
  redactions: number;
  redactedRegions: Box[];
  captureEngine: string;
  confirmation: string;
  elapsedMs: number;
  displays: {
    displayId: number;
    frame: Box;
    scaleX: number;
    scaleY: number;
    rotationDegrees: number;
  }[];
};

export async function assertPrivateCapturePixels(
  probe: string,
  privateDirectory: string,
  artifact: string,
  metadata: CaptureMetadata,
  png: Buffer,
) {
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const imagePath = resolve(artifact, "redacted.png");
  await writeFile(imagePath, png);
  const region = metadata.redactedRegions[0];
  const sx = metadata.pixelWidth / metadata.frame.width;
  const sy = metadata.pixelHeight / metadata.frame.height;
  const queries = resolve(privateDirectory, "queries.json");
  await writeFile(
    queries,
    JSON.stringify({
      classes: {
        green: [0, 176, 79, 24],
        red: [255, 0, 0, 8],
        orange: [255, 128, 0, 8],
      },
      regions: [
        {
          name: "secure",
          x: Math.floor((region.x - metadata.frame.x) * sx),
          y: Math.floor((region.y - metadata.frame.y) * sy),
          width:
            Math.ceil((region.x + region.width - metadata.frame.x) * sx) -
            Math.floor((region.x - metadata.frame.x) * sx),
          height:
            Math.ceil((region.y + region.height - metadata.frame.y) * sy) -
            Math.floor((region.y - metadata.frame.y) * sy),
        },
        ...[
          { name: "upright-red", y: 320 },
          { name: "upright-orange", y: 20 },
        ].map(({ name, y }) => ({
          name,
          x: Math.round(260 * sx),
          y: Math.round((metadata.frame.height - y - 30) * sy),
          width: Math.max(1, Math.floor(30 * sx)),
          height: Math.max(1, Math.floor(20 * sy)),
        })),
      ],
    }),
  );
  const pixels = JSON.parse(
    execFileSync(probe, [imagePath, queries], { encoding: "utf8" }),
  ) as {
    width: number;
    height: number;
    whole: { counts: { green: number } };
    regions: {
      pixels: number;
      min: number[];
      max: number[];
      counts: { red?: number; orange?: number };
    }[];
  };
  assert.equal(pixels.width, metadata.pixelWidth);
  assert.equal(pixels.height, metadata.pixelHeight);
  assert.ok(
    pixels.whole.counts.green > 20_000,
    "real fixture pixels retain their colour",
  );
  assert.deepEqual(pixels.regions[0].min, [120, 120, 120]);
  assert.deepEqual(pixels.regions[0].max, [120, 120, 120]);
  assert.ok(pixels.regions[0].pixels > 0);
  assert.equal(pixels.regions[1].counts.red, pixels.regions[1].pixels);
  assert.equal(pixels.regions[2].counts.orange, pixels.regions[2].pixels);
  await writeFile(
    resolve(artifact, "pixels.json"),
    `${JSON.stringify(pixels, null, 2)}\n`,
  );
}
