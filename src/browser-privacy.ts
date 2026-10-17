// Password inputs in browser images (docs/features/capture-privacy.md, items 29–30): tab
// recordings paint them through the stylesheet they already inject, tab screenshots mask them.
import type { Page } from "playwright-core";

/** The worker's secure-field fill (native/CapturePrivacy.swift). */
export const secureFill = "#787878";
const selector = 'input[type="password" i]';
/** Paints password inputs as a solid box whose characters (and their count) are invisible. */
export const passwordRule = `${selector}{background:${secureFill}!important;color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important;border-color:${secureFill}!important}`;
/** Fill password inputs in every attached frame, including each frame's open shadow roots. */
export const passwordMask = (page: Page) => ({
  mask: page.frames().map((frame) => frame.locator(selector)),
  maskColor: secureFill,
});

/** Every public Playwright screenshot surface keeps the same password mask as tab screenshots. */
export async function maskedScreenshotOptions(
  owner: object,
  fallback: Page,
  options: unknown,
) {
  let page = fallback;
  if (typeof Reflect.get(owner, "mainFrame") === "function")
    page = owner as Page;
  else if (typeof Reflect.get(owner, "page") === "function")
    page = (owner as { page(): Page }).page();
  else if (typeof Reflect.get(owner, "ownerFrame") === "function") {
    const frame = await (
      owner as { ownerFrame(): Promise<{ page(): Page } | null> }
    ).ownerFrame();
    if (!frame)
      throw new Error(
        "capture_target_unavailable: the screenshot element has no frame",
      );
    page = frame.page();
  }
  const supplied = (options ?? {}) as Record<string, unknown>;
  if (supplied.mask !== undefined && !Array.isArray(supplied.mask))
    throw new TypeError("Screenshot mask must be an array of locators");
  return {
    ...supplied,
    mask: [
      ...((supplied.mask as unknown[] | undefined) ?? []),
      ...passwordMask(page).mask,
    ],
    maskColor: secureFill,
  };
}
