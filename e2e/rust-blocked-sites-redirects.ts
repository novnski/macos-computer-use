// Called by rust-blocked-sites in the guest: blocked-site redirects that start inside a frame-scoped
// goto or in a new tab opened directly on a redirecting URL.
//
// Failure inventory, written before the fix. Frame-scoped goto: only the top-level navigation was
// guarded, so an allowed frame URL redirecting to a blocked host sends the blocked request; an
// out-of-process frame's hop escapes interception on the tab session; the refusal surfaces as a bare
// navigation failure instead of site_blocked_by_user; a refusal from the initial-URL check proves
// nothing about the redirect, so the allowed hop must reach the fixture. New tab on a redirecting
// URL: Chrome starts the navigation before any interception exists, so the blocked hop leaves; the
// refused tab stays open and usable; the refusal arrives only after the blocked request was sent.
import assert from "node:assert/strict";
import type { BrowserContext } from "playwright-core";

/** Fixture routes: `/hop/<case>` redirects to the blocked host; `/framed` holds two frames. */
export function redirectFixture(
  path: string,
  port: number | undefined,
): Response | undefined {
  // Each case has its own allowed hop, so the request log shows which one was sent.
  if (path.startsWith("/hop/"))
    return new Response("", {
      status: 302,
      headers: {
        location: `http://blocked.test:${port}/landed/${path.slice(5)}`,
      },
    });
  // One same-site frame (in the page's process) and one cross-site frame (its own process).
  if (path === "/framed")
    return new Response(
      `<!doctype html><title>Framed fixture</title><h1>Framed</h1><iframe name="local" src="/frame-local"></iframe><iframe name="remote" src="http://away.test:${port}/frame-remote"></iframe>`,
      { headers: { "content-type": "text/html" } },
    );
  return undefined;
}

export async function redirectScenarios(input: {
  context: BrowserContext;
  cell: (code: string, error?: RegExp) => Promise<unknown>;
  settle: () => Promise<void>;
  hits: string[];
  hitsFor: (name: string) => string[];
  at: (name: string, path?: string) => string;
  port: number | undefined;
  tabCount: () => Promise<number>;
  findings: Record<string, unknown>;
}) {
  const { context, cell, settle, hits, hitsFor, at, port, tabCount, findings } =
    input;

  // A frame-scoped goto is refused at the redirect too, in the page's process and out of it.
  const framedUrl = at("home.test", "/framed");
  await cell(
    `var framed=await browser.tabs.new({url:${JSON.stringify(framedUrl)}}); await framed.playwright.waitForLoadState('load');`,
  );
  const framedPage = context.pages().find((page) => page.url() === framedUrl);
  if (framedPage) {
    // Playwright's own CDP view: an "iframe" target exists only for an out-of-process frame.
    const session = await context.newCDPSession(framedPage);
    const targets = (await session.send("Target.getTargets")) as {
      targetInfos: { type: string; url: string }[];
    };
    findings.frameTargets = targets.targetInfos
      .filter((target) => target.type === "iframe")
      .map((target) => target.url);
    await session.detach().catch(() => {});
  }
  for (const [frame, name] of [
    ["local", "home.test"],
    ["remote", "away.test"],
  ] as const) {
    const hop = at(name, `/hop/frame-${frame}`);
    const before = hitsFor("blocked.test").length;
    await cell(
      `await framed.playwright.frame(${JSON.stringify(frame)}).goto(${JSON.stringify(hop)});`,
      /site_blocked_by_user/,
    );
    await settle();
    assert.ok(
      hits.includes(`${name}:${port}/hop/frame-${frame}`),
      `the ${frame} frame's allowed hop was sent`,
    );
    assert.equal(
      hitsFor("blocked.test").length,
      before,
      `the ${frame} frame's redirect to a blocked site sent nothing`,
    );
  }
  findings.framesAfterRefusal = framedPage
    ?.frames()
    .map((frame) => frame.url());

  // A new tab opened directly on a redirecting URL: refused at the redirect and closed.
  const tabs = await tabCount();
  const before = hitsFor("blocked.test").length;
  await cell(
    `await browser.tabs.new({url:${JSON.stringify(at("away.test", "/hop/new-tab"))}});`,
    /site_blocked_by_user/,
  );
  await settle();
  assert.ok(
    hits.includes(`away.test:${port}/hop/new-tab`),
    "the new tab's allowed hop was sent",
  );
  assert.equal(
    hitsFor("blocked.test").length,
    before,
    "the new tab's redirect to a blocked site sent nothing",
  );
  assert.equal(await tabCount(), tabs, "the refused new tab did not stay open");
}
