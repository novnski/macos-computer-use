// E2E support: expected privacy geometry comes only from the native fixture's AppKit receipt.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export type MaskBox = { x: number; y: number; width: number; height: number };
export type NativePrivacyReceipt = {
  pid: number;
  windowNumber: number;
  source: "appkit_view_to_screen";
  coordinateSpace: "quartz_global_points";
  windowFrame: MaskBox;
  secureControls: { identifier: string; frame: MaskBox }[];
};

function validBox(box: MaskBox) {
  assert.ok(
    box && [box.x, box.y, box.width, box.height].every(Number.isFinite),
  );
  assert.ok(box.width > 0 && box.height > 0, "empty native privacy geometry");
}

export async function nativePrivacyReceipt(
  path: string,
  pid: number,
  windowNumber?: number,
): Promise<NativePrivacyReceipt> {
  const state = JSON.parse(await readFile(path, "utf8"));
  assert.equal(
    state.pid,
    pid,
    "privacy geometry must belong to the live fixture",
  );
  assert.ok(Number.isInteger(state.windowNumber) && state.windowNumber > 0);
  if (windowNumber !== undefined)
    assert.equal(state.windowNumber, windowNumber);
  assert.equal(state.compositorReady, true);
  assert.equal(state.compositor.ownerPid, pid);
  assert.equal(state.compositor.windowNumber, state.windowNumber);
  const geometry = state.privacyGeometry as Omit<
    NativePrivacyReceipt,
    "pid" | "windowNumber"
  >;
  assert.equal(geometry?.source, "appkit_view_to_screen");
  assert.equal(geometry.coordinateSpace, "quartz_global_points");
  validBox(geometry.windowFrame);
  assert.equal(geometry.secureControls.length, 1);
  assert.equal(geometry.secureControls[0].identifier, "privacy-secret");
  validBox(geometry.secureControls[0].frame);
  return { pid, windowNumber: state.windowNumber, ...geometry };
}

export function expectedSecureMasks(receipt: NativePrivacyReceipt): MaskBox[] {
  // This is the required privacy contract, not a value read from product redactedRegions.
  const paddingPoints = 2;
  return receipt.secureControls.map(({ frame }) => ({
    x: frame.x - paddingPoints,
    y: frame.y - paddingPoints,
    width: frame.width + 2 * paddingPoints,
    height: frame.height + 2 * paddingPoints,
  }));
}

export function assertMasksCoverNativeControls(
  expected: MaskBox[],
  reported: MaskBox[],
) {
  for (const region of reported) validBox(region);
  for (const region of expected)
    assert.ok(
      reported.some(
        (mask) =>
          mask.x <= region.x + 0.001 &&
          mask.y <= region.y + 0.001 &&
          mask.x + mask.width >= region.x + region.width - 0.001 &&
          mask.y + mask.height >= region.y + region.height - 0.001,
      ),
      "reported masks must cover the independent native control and two-point padding",
    );
}

export function nativeMaskPixels(
  region: MaskBox,
  imageFrame: MaskBox,
  pixelWidth: number,
  pixelHeight: number,
) {
  validBox(region);
  validBox(imageFrame);
  assert.ok(Number.isInteger(pixelWidth) && pixelWidth > 0);
  assert.ok(Number.isInteger(pixelHeight) && pixelHeight > 0);
  const sx = pixelWidth / imageFrame.width;
  const sy = pixelHeight / imageFrame.height;
  const x = Math.floor((region.x - imageFrame.x) * sx);
  const y = Math.floor((region.y - imageFrame.y) * sy);
  const width = Math.ceil((region.x + region.width - imageFrame.x) * sx) - x;
  const height = Math.ceil((region.y + region.height - imageFrame.y) * sy) - y;
  assert.ok(x >= 0 && y >= 0 && width > 0 && height > 0);
  assert.ok(
    x + width <= pixelWidth && y + height <= pixelHeight,
    "the complete independent padded mask must fit without clipping",
  );
  return { x, y, width, height };
}
