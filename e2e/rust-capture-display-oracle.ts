import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type FixtureWindow,
  type Inventory,
  intersects,
  validateCaptureGeometry,
} from "./rust-capture-display-geometry.js";
import type { CaptureMetadata } from "./rust-capture-pixels.js";

export async function assertNativeDisplayPixels(
  probe: string,
  directory: string,
  window: FixtureWindow,
  metadata: CaptureMetadata,
  inventory: Inventory,
  png: Buffer,
) {
  const imagePath = resolve(directory, `${window.name}.png`);
  await writeFile(imagePath, png);
  const { scaleX, scaleY } = validateCaptureGeometry(
    metadata,
    window,
    inventory,
  );
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(window.markers.length, 4);
  assert.deepEqual(
    window.markers.map((marker) => marker.name),
    [
      "upper-left-red",
      "upper-right-orange",
      "lower-left-blue",
      "lower-right-yellow",
    ],
  );
  const classes = Object.fromEntries(
    window.markers.map((marker) => [marker.name, [...marker.rgb, 8]]),
  );
  const regions = window.markers.map((marker) => {
    // Six points inside the native patch avoids antialiasing and titlebar/compositor edges.
    // These are two independent axis transforms. Display rotation is never applied to the PNG.
    const x = Math.ceil((marker.frame.x + 6 - metadata.frame.x) * scaleX);
    const y = Math.ceil((marker.frame.y + 6 - metadata.frame.y) * scaleY);
    const width = Math.floor((marker.frame.width - 12) * scaleX);
    const height = Math.floor((marker.frame.height - 12) * scaleY);
    assert.ok(x >= 0 && y >= 0 && width > 0 && height > 0);
    assert.ok(
      x + width <= metadata.pixelWidth && y + height <= metadata.pixelHeight,
      "every complete marker probe must fit in the full-window PNG",
    );
    return { name: marker.name, x, y, width, height };
  });
  const queryPath = resolve(directory, `${window.name}-queries.json`);
  await writeFile(
    queryPath,
    `${JSON.stringify({ classes, regions }, null, 2)}\n`,
  );
  const pixels = JSON.parse(
    execFileSync(probe, [imagePath, queryPath], {
      encoding: "utf8",
    }),
  ) as {
    width: number;
    height: number;
    regions: { name: string; pixels: number; counts: Record<string, number> }[];
  };
  // Preserve the actual probe output even when a later assertion fails.
  await writeFile(
    resolve(directory, `${window.name}-pixels.json`),
    `${JSON.stringify({ imagePath, queryPath, scaleX, scaleY, pixels }, null, 2)}\n`,
  );
  assert.equal(pixels.width, metadata.pixelWidth);
  assert.equal(pixels.height, metadata.pixelHeight);
  assert.equal(pixels.regions.length, regions.length);
  for (const [index, expected] of regions.entries()) {
    const measured = pixels.regions[index];
    assert.equal(measured.name, expected.name);
    assert.equal(
      measured.pixels,
      expected.width * expected.height,
      "PixelProbe must not silently clip a query",
    );
    assert.equal(
      measured.counts[expected.name],
      measured.pixels,
      `${window.name}: native ${expected.name} patch must stay upright`,
    );
  }
  const outside = window.markers
    .filter((marker) =>
      inventory.displays.every(
        (display) => !intersects(marker.frame, display.frame),
      ),
    )
    .map((marker) => marker.name);
  if (window.name === "off-display-left")
    assert.ok(
      outside.length >= 2,
      "off-display case needs actual colour probes outside the native display union",
    );
  if (window.name === "mixed-density-crossing")
    assert.ok(metadata.displays.length >= 2);
  const evidence = {
    imagePath,
    queryPath,
    pngSha256: createHash("sha256").update(png).digest("hex"),
    scaleX,
    scaleY,
    offDisplayMarkers: outside,
    pixels,
  };
  await writeFile(
    resolve(directory, `${window.name}-pixels.json`),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
  return evidence;
}
