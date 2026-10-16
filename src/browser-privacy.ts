// Password inputs in browser images (docs/features/capture-privacy.md, items 29–30): tab
// recordings paint them through the stylesheet they already inject, tab screenshots mask them.
import type { Page } from "playwright-core";

/** The worker's secure-field fill (native/CapturePrivacy.swift). */
export const secureFill = "#787878";
const selector = 'input[type="password" i]';
/** Paints password inputs as a solid box whose characters (and their count) are invisible. */
export const passwordRule = `${selector}{background:${secureFill}!important;color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important;border-color:${secureFill}!important}`;
/** Playwright screenshot options that fill every password input, open shadow roots included. */
export const passwordMask = (page: Page) => ({
  mask: [page.locator(selector)],
  maskColor: secureFill,
});
