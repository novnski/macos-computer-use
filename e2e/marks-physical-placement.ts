import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export type Box = { x: number; y: number; width: number; height: number };
export type WindowOrder = {
  frontmostPid: number;
  frontmostBundleId: string;
  pointer: { x: number; y: number };
  windows: {
    id: number;
    pid: number;
    owner: string;
    alpha: number;
    bounds: Box;
  }[];
  screens: { frame: Box; visible: Box }[];
};

export async function compileMarksFixture(
  root: string,
  output: string,
  log: string,
) {
  const sources = resolve(root, "build/marks-fixture-src");
  await mkdir(sources, { recursive: true });
  const main = resolve(sources, "main.swift");
  await copyFile(resolve(root, "e2e/MarksFixture.swift"), main);
  const compiled = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      main,
      "e2e/MarksBoard.swift",
      "-o",
      output,
    ],
    { cwd: root, encoding: "utf8" },
  );
  await writeFile(log, compiled.stdout + compiled.stderr);
  assert.equal(compiled.status, 0, `Compile marks fixture; see ${log}`);
}

export function readMarksWindowOrder(binary: string): WindowOrder {
  const result = spawnSync(binary, ["--window-order"], { encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    `WindowServer order probe failed: ${result.stderr}`,
  );
  return JSON.parse(result.stdout) as WindowOrder;
}

export const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

const contains = (outer: Box, inner: Box) =>
  outer.x <= inner.x &&
  outer.y <= inner.y &&
  outer.x + outer.width >= inner.x + inner.width &&
  outer.y + outer.height >= inner.y + inner.height;

const grow = (bounds: Box, margin: number): Box => ({
  x: bounds.x - margin,
  y: bounds.y - margin,
  width: bounds.width + 2 * margin,
  height: bounds.height + 2 * margin,
});

/** The VM's first NSScreen is its existing primary display. Reserve room for the cover fixture. */
export function planPhysicalMarksPlacement(
  order: WindowOrder,
  size: Pick<Box, "width" | "height">,
  margin = 20,
) {
  const visible = order.screens[0]?.visible;
  assert.ok(visible, "the primary physical display must be observable");
  assert.ok(
    order.frontmostPid > 0 &&
      Number.isFinite(order.pointer?.x) &&
      Number.isFinite(order.pointer?.y),
    "the native oracle must report foreground and pointer",
  );
  const anchorIndex = order.windows.reduce(
    (next, window, index) =>
      window.pid === order.frontmostPid ? index + 1 : next,
    0,
  );
  const anchor = order.windows[anchorIndex]?.id;
  const obstacles = order.windows
    .slice(0, anchorIndex)
    .filter((window) => window.pid === order.frontmostPid || window.alpha > 0.5)
    .map((window) => window.bounds);
  obstacles.push({ ...order.pointer, width: 1, height: 1 });
  const xs = new Set([
    Math.ceil(visible.x + margin),
    ...obstacles.map((rect) => Math.ceil(rect.x + rect.width + margin)),
  ]);
  const ys = new Set([
    Math.ceil(visible.y + margin),
    ...obstacles.map((rect) => Math.ceil(rect.y + rect.height + margin)),
  ]);
  for (const y of ys) {
    for (const x of xs) {
      const frame = { x, y, ...size };
      const padded = grow(frame, margin);
      if (
        contains(visible, padded) &&
        !obstacles.some((rect) => intersects(rect, padded))
      ) {
        return {
          frame,
          anchor,
          visible,
          frontmostPid: order.frontmostPid,
          pointer: order.pointer,
        };
      }
    }
  }
  throw new Error(
    `No unobstructed physical-display region for the marks fixture ${JSON.stringify({ size, visible, frontmost: order.frontmostBundleId, obstacles })}`,
  );
}

export type PhysicalMarksPlacement = ReturnType<
  typeof planPhysicalMarksPlacement
>;

export const physicalMarksArgs = (placement: PhysicalMarksPlacement) => [
  `--at=${placement.frame.x},${placement.frame.y}`,
  ...(placement.anchor === undefined ? [] : [`--above=${placement.anchor}`]),
];

export function requirePhysicalMarksPlacement(
  order: WindowOrder,
  placement: PhysicalMarksPlacement,
  pid: number,
  visible: boolean,
) {
  assert.equal(
    order.frontmostPid,
    placement.frontmostPid,
    "foreground changed during fixture placement",
  );
  assert.deepEqual(
    order.pointer,
    placement.pointer,
    "pointer changed during fixture placement",
  );
  const index = order.windows.findIndex((window) => window.pid === pid);
  const window = order.windows[index];
  assert.ok(
    window,
    "WindowServer must publish the fixture before reveal or input",
  );
  for (const field of ["x", "y", "width", "height"] as const) {
    assert.ok(
      Math.abs(window.bounds[field] - placement.frame[field]) <= 1,
      `unexpected fixture ${field}: ${JSON.stringify({ actual: window.bounds, requested: placement.frame })}`,
    );
  }
  assert.ok(
    visible ? window.alpha > 0.99 : window.alpha < 0.01,
    "unexpected fixture visibility during placement readback",
  );
  const padded = grow(window.bounds, 10);
  assert.ok(
    contains(order.screens[0].visible, padded),
    "fixture and cover must fit the primary display",
  );
  const overlapping = order.windows.filter(
    (item, i) =>
      (item.pid === order.frontmostPid || (i < index && item.alpha > 0.5)) &&
      intersects(item.bounds, padded),
  );
  assert.deepEqual(
    overlapping,
    [],
    "fixture placement is covered or overlaps the foreground app",
  );
  return window;
}
