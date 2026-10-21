// Pure validation of native evidence, not a display simulator or an independent test suite.
import assert from "node:assert/strict";
import type { CaptureMetadata } from "./rust-capture-pixels.js";

export type Box = { x: number; y: number; width: number; height: number };
export type NativeDisplay = {
  displayId: number;
  frame: Box;
  rotationDegrees: number;
  mirrorOf: number;
  backingScaleX: number | null;
  backingScaleY: number | null;
  mode: null | {
    width: number;
    height: number;
    pixelWidth: number;
    pixelHeight: number;
  };
};
export type Inventory = { observedAt: string; displays: NativeDisplay[] };
export type Scenario = { name: string; frame: Box };
export type Marker = { name: string; frame: Box; rgb: number[] };
export type FixtureWindow = {
  name: string;
  windowId: number;
  ownerPid: number;
  frame: Box;
  markers: Marker[];
  compositorReady: boolean;
};

export function near(actual: number, expected: number, tolerance = 0.001) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${actual} differs from ${expected} by more than ${tolerance}`,
  );
}

export function validateBox(box: Box) {
  assert.ok(Object.values(box).every(Number.isFinite), "non-finite geometry");
  assert.ok(box.width > 0 && box.height > 0, "empty geometry");
}

export function intersects(a: Box, b: Box) {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

export function displayScales(display: NativeDisplay) {
  const mode = display.mode;
  assert.ok(mode, "native mode missing");
  assert.ok(Object.values(mode).every((value) => value > 0));
  let x = mode.pixelWidth / mode.width;
  let y = mode.pixelHeight / mode.height;
  const rotation = ((display.rotationDegrees % 360) + 360) % 360;
  assert.ok(
    [0, 90, 180, 270].includes(rotation),
    "unsupported native rotation",
  );
  if (rotation === 90 || rotation === 270) [x, y] = [y, x];
  return { x, y };
}

function crossing(a: NativeDisplay, b: NativeDisplay): Box | undefined {
  const left = a.frame;
  const right = b.frame;
  const overlapY =
    Math.min(left.y + left.height, right.y + right.height) -
    Math.max(left.y, right.y);
  if (Math.abs(left.x + left.width - right.x) <= 1 && overlapY >= 300)
    return {
      x: right.x - 200,
      y: Math.max(left.y, right.y) + (overlapY - 280) / 2,
      width: 400,
      height: 280,
    };
  const overlapX =
    Math.min(left.x + left.width, right.x + right.width) -
    Math.max(left.x, right.x);
  if (Math.abs(left.y + left.height - right.y) <= 1 && overlapX >= 440)
    return {
      x: Math.max(left.x, right.x) + (overlapX - 420) / 2,
      y: right.y - 150,
      width: 420,
      height: 300,
    };
  return undefined;
}

export function planNativeDisplays(inventory: Inventory) {
  const reasons: string[] = [];
  const displays = inventory.displays.filter(
    (display) => display.mirrorOf === 0,
  );
  assert.equal(
    new Set(inventory.displays.map((d) => d.displayId)).size,
    inventory.displays.length,
    "duplicate native display IDs",
  );
  for (const display of displays) validateBox(display.frame);
  if (displays.length < 2)
    reasons.push("two_active_unmirrored_displays_required");
  if (
    displays.some(
      (display) =>
        !display.mode ||
        display.backingScaleX === null ||
        display.backingScaleY === null,
    )
  )
    reasons.push("independent_native_density_unavailable");
  if (
    !displays.some((display) =>
      [90, 270].includes(((display.rotationDegrees % 360) + 360) % 360),
    )
  )
    reasons.push("native_quarter_turn_rotation_required");
  let boundary: Box | undefined;
  for (const a of displays)
    for (const b of displays) {
      if (a === b || !a.mode || !b.mode) continue;
      const sa = displayScales(a);
      const sb = displayScales(b);
      if (Math.abs(sa.x - sb.x) > 0.01 || Math.abs(sa.y - sb.y) > 0.01)
        boundary ??= crossing(a, b);
    }
  if (!boundary) reasons.push("adjacent_mixed_density_displays_required");
  if (
    displays.some(
      (display) => display.frame.width < 640 || display.frame.height < 480,
    )
  )
    reasons.push("display_too_small_for_native_markers");
  if (reasons.length) return { ready: false as const, reasons, scenarios: [] };
  const scenarios: Scenario[] = displays.map((display, index) => ({
    name: `display-${display.displayId}`,
    frame: {
      x: display.frame.x + 80,
      y: display.frame.y + 100,
      width: 350 + index * 11,
      height: 260 + index * 13,
    },
  }));
  assert.ok(boundary);
  scenarios.push({ name: "mixed-density-crossing", frame: boundary });
  const leftmost = displays.reduce((a, b) => (a.frame.x < b.frame.x ? a : b));
  scenarios.push({
    name: "off-display-left",
    frame: {
      x: leftmost.frame.x - 240,
      y: leftmost.frame.y + 120,
      width: 480,
      height: 320,
    },
  });
  return { ready: true as const, reasons, scenarios };
}

export function sameTopology(before: Inventory, after: Inventory) {
  assert.deepEqual(after.displays, before.displays, "native topology changed");
}

export function validateCaptureGeometry(
  metadata: CaptureMetadata,
  window: FixtureWindow,
  inventory: Inventory,
) {
  validateBox(metadata.frame);
  assert.equal(metadata.app.pid, window.ownerPid);
  assert.equal(metadata.windowId, window.windowId);
  assert.equal(metadata.captureEngine, "screen_capture_kit");
  for (const key of ["x", "y", "width", "height"] as const)
    near(metadata.frame[key], window.frame[key], 2);
  const expected = inventory.displays.filter((display) =>
    intersects(window.frame, display.frame),
  );
  assert.deepEqual(
    metadata.displays.map((d) => d.displayId).sort(),
    expected.map((d) => d.displayId).sort(),
    "intersecting native display IDs",
  );
  for (const display of metadata.displays) {
    const native = expected.find(
      (item) => item.displayId === display.displayId,
    );
    assert.ok(native);
    const scale = displayScales(native);
    for (const key of ["x", "y", "width", "height"] as const)
      near(display.frame[key], native.frame[key]);
    near(display.rotationDegrees, native.rotationDegrees);
    near(display.scaleX, scale.x);
    near(display.scaleY, scale.y);
    assert.ok(native.backingScaleX !== null && native.backingScaleY !== null);
    near(display.scaleX, native.backingScaleX);
    near(display.scaleY, native.backingScaleY);
    const pixels = display as typeof display & {
      pixelWidth: number;
      pixelHeight: number;
    };
    near(pixels.pixelWidth, Math.round(native.frame.width * scale.x), 0);
    near(pixels.pixelHeight, Math.round(native.frame.height * scale.y), 0);
  }
  assert.ok(Number.isInteger(metadata.pixelWidth) && metadata.pixelWidth > 0);
  assert.ok(Number.isInteger(metadata.pixelHeight) && metadata.pixelHeight > 0);
  return {
    scaleX: metadata.pixelWidth / metadata.frame.width,
    scaleY: metadata.pixelHeight / metadata.frame.height,
  };
}
