// The mask oracle comes from AppKit's actual secure view geometry, never product metadata.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";

type Box = { x: number; y: number; width: number; height: number };
export async function verifyPerceptionPrivacy(
  client: Client,
  artifact: string,
  privateDirectory: string,
  secure: Box | undefined,
  window: Box,
  imageBounds: Box,
) {
  assert.ok(secure, "Independent native secure-control receipt is absent");
  assert.ok(secure.x > window.x && secure.y > window.y);
  const region = {
    x: secure.x - window.x + imageBounds.x - 2,
    y: secure.y - window.y + imageBounds.y - 2,
    width: secure.width + 4,
    height: secure.height + 4,
  };
  const reply = await client.callTool({
    name: "macos_zoom",
    arguments: { region, maxLongEdge: 8192, maxPixels: 40_000_000 },
  });
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  const image = reply.content.find((item) => item.type === "image");
  assert.ok(image?.type === "image");
  const bytes = Buffer.from(image.data, "base64");
  const path = resolve(artifact, "native-secure-mask.png");
  await writeFile(path, bytes);
  const probe = resolve(privateDirectory, "pixel-probe");
  execFileSync(
    "xcrun",
    ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probe],
    { cwd: resolve(import.meta.dir, "..") },
  );
  const queries = resolve(privateDirectory, "secure-queries.json");
  await writeFile(
    queries,
    JSON.stringify({
      classes: {},
      regions: [
        {
          name: "entire-padded-native-control",
          x: 0,
          y: 0,
          width: bytes.readUInt32BE(16),
          height: bytes.readUInt32BE(20),
        },
      ],
    }),
  );
  const pixels = JSON.parse(
    execFileSync(probe, [path, queries], { encoding: "utf8" }),
  ) as { regions: { pixels: number; min: number[]; max: number[] }[] };
  await writeFile(
    resolve(artifact, "native-secure-mask-pixels.json"),
    JSON.stringify(
      { nativeControl: secure, expected: region, pixels },
      null,
      2,
    ),
  );
  const measured = pixels.regions[0];
  assert.ok(measured && measured.pixels > 0);
  // Rust's documented full-density privacy fill is opaque #787878. Requiring both extrema
  // across the independently derived padded field checks every pixel, not just its average.
  assert.deepEqual(measured.min, [120, 120, 120]);
  assert.deepEqual(measured.max, [120, 120, 120]);
}
