import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
export async function scenario24(suiteContext: {
  reset: typeof import("./batch.js").reset;
  dir: typeof import("./batch.js").dir;
  call: typeof import("./batch.js").call;
  bundleId: typeof import("./batch.js").bundleId;
  ok: typeof import("./batch.js").ok;
  decodePng: typeof import("./batch.js").decodePng;
  magentaBox: typeof import("./batch.js").magentaBox;
}) {
  const { reset, dir, call, bundleId, ok, decodePng, magentaBox } =
    suiteContext;

  await reset();
  const shotPath = resolve(dir, "pixel-shot.png");
  const pixelsPath = resolve(dir, "pixels.json");
  const shot = await call("js", {
    code: `var pixelApp = await cua.getApp(${JSON.stringify(bundleId)}); var pixelShot = await pixelApp.getScreenshot({ emit: false, format: "png" }); require("fs").writeFileSync(${JSON.stringify(shotPath)}, pixelShot);`,
  });
  ok(shot, "screenshot cell");
  const png = decodePng(await readFile(shotPath));
  const box = magentaBox(png);
  const cy = Math.round((box.minY + box.maxY) / 2);
  const points = [
    [Math.round((box.minX + box.maxX) / 2), cy],
    [Math.max(0, box.minX - 8), cy],
    [png.width - 1, png.height - 1],
  ];
  const read = await call("js", {
    code: `var found = []; for (const [x, y] of ${JSON.stringify(points)}) found.push(await pixelApp.getPixel(x, y)); var outside = ""; try { await pixelApp.getPixel(${png.width}, 0); } catch (error) { outside = String(error); } require("fs").writeFileSync(${JSON.stringify(pixelsPath)}, JSON.stringify({ found, outside }));`,
  });
  ok(read, "getPixel cell");
  const { found, outside } = JSON.parse(await readFile(pixelsPath, "utf8"));
  points.forEach(([x, y], index) => {
    const at = (y * png.width + x) * png.channels;
    const [r, g, b] = png.pixels.subarray(at, at + 3);
    assert.deepEqual(
      [found[index].r, found[index].g, found[index].b],
      [r, g, b],
      `pixel (${x}, ${y})`,
    );
    assert.match(found[index].hex, /^#[0-9a-f]{6}$/);
  });
  const target = found[0];
  assert.ok(target.r > 200 && target.g < 100 && target.b > 200, target.hex);
  assert.match(outside, /outside the \d+x\d+ screenshot/);
  return { points, found };
}
