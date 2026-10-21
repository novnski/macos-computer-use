// CDP sets up/reads the fixture; MCP performs the measured typing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { RustCdp } from "./rust-cdp.js";
import {
  captureChromeBackgroundKeysReadback,
  type PageState,
} from "./rust-type-text-d2-chromium-readback.js";
import { stopBackgroundApp } from "./rust-type-text-d2-cleanup.js";
import {
  callText,
  type D2Context,
  element,
  eventually,
  type Observation,
  observe,
  requireSuccess,
  requireTrue,
  type TypeResult,
} from "./rust-type-text-d2-core.js";
import { privateCheck } from "./rust-type-text-d2-evidence.js";
import { rustTypeTextD2Page } from "./rust-type-text-d2-page.js";
import { safeTypeMetadata } from "./rust-type-text-d2-progress.js";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const full = (result: TypeResult, route: string, text: string) => {
  const typing = result.typing;
  const safe = JSON.stringify(safeTypeMetadata(result));
  requireTrue(
    typing?.route === route && typing.verified === true,
    `${route}: Chromium text unverified: ${safe}`,
  );
  requireTrue(
    typing.totalUtf16Units === text.length &&
      typing.postedUtf16Units === text.length &&
      typing.confirmedUtf16Units === text.length,
    `${route}: Chromium progress did not cover exact text: ${safe}`,
  );
};
function assertTrustedInput(
  state: PageState,
  id: string,
  text: string,
  label: string,
  route: "keys" | "value" = "keys",
) {
  const before = state.events.filter(
    (event) => event.type === "beforeinput" && event.id === id,
  );
  const input = state.events.filter(
    (event) => event.type === "input" && event.id === id,
  );
  const keys = state.events.filter(
    (event) => ["keydown", "keyup"].includes(event.type) && event.id === id,
  );
  if (route === "keys") {
    requireTrue(
      before.length > 0 && input.length === before.length,
      `${label}: missing paired DOM input events`,
    );
    requireTrue(
      keys.some((event) => event.type === "keydown") &&
        keys.some((event) => event.type === "keyup"),
      `${label}: missing DOM key events`,
    );
  } else {
    requireTrue(
      input.length === 1,
      `${label}: value route did not emit one input event`,
    );
    requireTrue(
      before.length <= 1,
      `${label}: value route emitted duplicate beforeinput`,
    );
  }
  requireTrue(
    before.concat(input, keys).every((event) => event.trusted),
    `${label}: untrusted renderer event`,
  );
  if (route === "keys" && !text.includes("\n") && !text.includes("\t"))
    requireTrue(
      input.reduce((sum, event) => sum + event.dataUnits, 0) === text.length,
      `${label}: duplicate or missing DOM text units`,
    );
}

export async function runChromiumTypeTextD2(h: D2Context) {
  const profile = resolve(h.privateDirectory, "chrome-profile");
  const evidencePath = resolve(h.privateDirectory, "chromium-evidence.jsonl");
  const pagePath = resolve(h.artifact, "rust-type-text-d2.html");
  const pageUrl = pathToFileURL(pagePath).href;
  const backgroundText = `D2-CHROME-${Date.now()}-Ω🙂`;
  const autoText = `D2-AUTO-${Date.now()}-Ω🙂`;
  const leasedText = `D2-LEASE-${Date.now()}-e\u0301🙂`;
  let chrome: BackgroundApp | undefined;
  let browserCdp: RustCdp | undefined;
  let pageCdp: RustCdp | undefined;
  let chromePid = 0;
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await chmod(profile, 0o700);
  await writeFile(pagePath, rustTypeTextD2Page);
  try {
    const cache = resolve(homedir(), "Library/Caches/ms-playwright");
    const version = (await readdir(cache))
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
    requireTrue(version, "Chrome for Testing is not installed");
    const chromeApp = resolve(
      cache,
      version,
      "chrome-mac-arm64/Google Chrome for Testing.app",
    );
    let devtools = "";
    chrome = await launchInBackground(
      chromeApp,
      [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "--password-store=basic",
        "--remote-debugging-port=0",
        "--no-startup-window",
      ],
      async () => {
        const port = (
          await readFile(resolve(profile, "DevToolsActivePort"), "utf8")
        ).split("\n")[0];
        if (!/^\d+$/.test(port)) return undefined;
        devtools = `http://127.0.0.1:${port}`;
        const info = (await (
          await fetch(`${devtools}/json/version`)
        ).json()) as { webSocketDebuggerUrl: string };
        browserCdp ??= await RustCdp.open(info.webSocketDebuggerUrl);
        const processes = await browserCdp.send<{
          processInfo: { type: string; id: number }[];
        }>("SystemInfo.getProcessInfo");
        return processes.processInfo.find((item) => item.type === "browser")
          ?.id;
      },
      20_000,
    );
    chromePid = chrome.pid;
    execFileSync("open", ["-b", h.userFront.bundleId]);
    await eventually(
      () => Promise.resolve(frontmostApp()),
      (front) => front.pid === h.userFront.pid,
      "restore user after Chrome launch",
    );
    requireTrue(browserCdp, "Chrome browser CDP unavailable");
    const created = await browserCdp.send<{ targetId: string }>(
      "Target.createTarget",
      {
        url: pageUrl,
        newWindow: true,
        background: true,
        left: 160,
        top: 120,
        width: 900,
        height: 720,
      },
    );
    const pageTarget = await eventually(
      async () =>
        (
          (await (await fetch(`${devtools}/json/list`)).json()) as {
            id: string;
            webSocketDebuggerUrl: string;
          }[]
        ).find((item) => item.id === created.targetId),
      (value) => value !== undefined,
      "Chromium D2 page target not ready",
    );
    requireTrue(pageTarget, "Chromium D2 page target unavailable");
    pageCdp = await RustCdp.open(pageTarget.webSocketDebuggerUrl);
    const evaluate = async <T>(expression: string): Promise<T> => {
      requireTrue(pageCdp, "Chromium page CDP unavailable");
      const result = await pageCdp.send<{ result: { value: T } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true },
      );
      return result.result.value;
    };
    const check = privateCheck(
      h.check,
      () => evaluate<PageState>("window.__state()"),
      evidencePath,
    );
    await eventually(
      () => evaluate<boolean>("typeof window.__state === 'function'"),
      Boolean,
      "Chromium D2 page not ready",
    );
    await browserCdp.send("Target.activateTarget", {
      targetId: created.targetId,
    });
    const { targetInfos } = await browserCdp.send<{
      targetInfos: { targetId: string; type: string; url: string }[];
    }>("Target.getTargets");
    requireTrue(
      targetInfos.some(
        (item) =>
          item.targetId === created.targetId &&
          item.type === "page" &&
          item.url === pageUrl,
      ),
      "activated Chromium fixture target was not available",
    );
    const { windowId } = await browserCdp.send<{ windowId: number }>(
      "Browser.getWindowForTarget",
      { targetId: created.targetId },
    );
    requireTrue(windowId > 0, "activated Chromium fixture had no window");
    execFileSync("open", ["-b", h.userFront.bundleId]);
    await eventually(
      () => Promise.resolve(frontmostApp()),
      (front) => front.pid === h.userFront.pid,
      "restore user after Chrome page launch",
    );
    await eventually(
      () => evaluate<PageState>("window.__state()"),
      (state) => state.hasFocus === false,
      "Chromium fixture retained page focus after restore",
    );
    const reset = async (id: "one" | "multi" | "edit") => {
      await evaluate(`window.__reset(${JSON.stringify(id)})`);
      const state = await eventually(
        () => evaluate<PageState>("window.__state()"),
        (state) => state.active === id,
        `Chromium ${id} not focused`,
      );
      requireTrue(
        !state.events.some((event) =>
          ["beforeinput", "input", "keydown", "keyup"].includes(event.type),
        ),
        `Chromium ${id} setup generated typing events`,
      );
    };
    const observed = async (name: string): Promise<Observation> => {
      const candidate = await eventually(
        async () =>
          observe(h.client, String(chromePid), 2_000, 32).catch(
            () => undefined,
          ),
        (value) =>
          value?.app.pid === chromePid &&
          value.elements.some((item) =>
            [item.title, item.description].includes(name),
          ),
        `Chromium ${name} AX tree not ready`,
        20_000,
      );
      requireTrue(candidate, `Chromium ${name} observation missing`);
      return candidate;
    };

    await check("chromium_background_keys_trusted_input", async () => {
      await reset("one");
      const o = await observed("Chromium one-line input");
      const pageBefore = await evaluate<PageState>("window.__state()");
      requireTrue(
        o.app.active === false &&
          pageBefore.active === "one" &&
          pageBefore.hasFocus === false,
        "Chrome keys target/page was not background after setup",
      );
      const target = element(o, "Chromium one-line input");
      const result = requireSuccess(
        await callText(h.client, o.observationId, backgroundText, {
          text_route: "keys",
          expected_element_id: target.id,
        }),
        "Chrome background keys",
        { observation: o, target },
      );
      const { state, fresh, oneEvents, safe } =
        await captureChromeBackgroundKeysReadback({
          evaluateState: () => evaluate<PageState>("window.__state()"),
          observeFresh: () => observe(h.client, String(chromePid), 2_000, 32),
          target,
          text: backgroundText,
          result,
          chromePid,
          privateDirectory: h.privateDirectory,
        });
      requireTrue(
        result.typing?.verified === true,
        `Chrome background keys unverified: ${JSON.stringify(safe)}`,
      );
      full(result, "keys", backgroundText);
      requireTrue(
        result.keyRoute?.route === "background_event" &&
          result.keyRoute.syntheticFocus === true,
        `Chrome background keys did not use synthetic focus: ${JSON.stringify({ keyRouteBackground: safe.keyRouteBackground, syntheticFocus: safe.syntheticFocus })}`,
      );
      requireTrue(
        state?.one === backgroundText,
        "Chrome background text not read back",
      );
      requireTrue(
        state.oneSelection.start === backgroundText.length &&
          state.oneSelection.end === backgroundText.length,
        "Chrome background caret mismatch",
      );
      assertTrustedInput(state, "one", backgroundText, "Chrome background");
      requireTrue(
        oneEvents.filter((event) => event.type === "keydown").length > 0 &&
          oneEvents.filter((event) => event.type === "keydown").length ===
            oneEvents.filter((event) => event.type === "keyup").length,
        "Chrome background key down/up pairs differed",
      );
      requireTrue(
        state.hasFocus === false && fresh?.app.active === false,
        "Chrome background keys did not return app/page to background",
      );
      assertUserFocusKept(h.userFront, "Chrome background keys");
    });

    await check("chromium_default_auto_background_trusted_value", async () => {
      await reset("one");
      const o = await observed("Chromium one-line input");
      requireTrue(
        o.app.active === false,
        "Chrome auto target was not background",
      );
      const result = requireSuccess(
        await callText(h.client, o.observationId, autoText),
        "Chrome auto value route",
      );
      full(result, "value", autoText);
      const state = await eventually(
        () => evaluate<PageState>("window.__state()"),
        (value) => value.one === autoText,
        "Chrome auto value not read back",
      );
      requireTrue(
        state.oneSelection.start === autoText.length &&
          state.oneSelection.end === autoText.length,
        "Chrome auto caret mismatch",
      );
      assertTrustedInput(state, "one", autoText, "Chrome auto", "value");
      requireTrue(!state.hasFocus, "Chrome auto value route took page focus");
      assertUserFocusKept(h.userFront, "Chrome background auto value");
    });

    await check("chromium_foreground_auto_lease_trusted_input", async () => {
      await reset("one");
      const o = await observed("Chromium one-line input");
      const result = requireSuccess(
        await callText(h.client, o.observationId, leasedText, {
          foreground: "lease",
        }),
        "Chrome auto lease",
      );
      full(result, "keys", leasedText);
      requireTrue(
        result.keyRoute?.route === "foreground_session" &&
          result.keyRoute.syntheticFocus === false &&
          result.foregroundLease?.restored === true,
        "Chrome lease was not restored",
      );
      requireTrue(
        result.foregroundLease.previousPid === h.userFront.pid,
        "Chrome lease restored wrong app",
      );
      const state = await eventually(
        () => evaluate<PageState>("window.__state()"),
        (value) => value.one === leasedText,
        "Chrome leased text not read back",
      );
      requireTrue(
        state.oneSelection.start === leasedText.length &&
          state.oneSelection.end === leasedText.length,
        "Chrome leased caret mismatch",
      );
      assertTrustedInput(state, "one", leasedText, "Chrome leased");
      requireTrue(
        state.events
          .filter((event) => event.type === "input")
          .every((event) => event.hasFocus),
        "Chrome lease input had no page focus",
      );
      assertUserFocusKept(h.userFront, "Chrome text lease restoration");
    });

    await check("chromium_multiline_trusted_return_and_tab", async () => {
      await reset("multi");
      const o = await observed("Chromium multiline editor");
      const text = "ChromeLine1\nChromeLine2\tEnd";
      const result = requireSuccess(
        await callText(h.client, o.observationId, text, {
          text_route: "keys",
          foreground: "lease",
        }),
        "Chrome multiline controls",
      );
      full(result, "keys_lines", text);
      const state = await eventually(
        () => evaluate<PageState>("window.__state()"),
        (value) => value.multi === text,
        "Chrome multiline text not read back",
      );
      requireTrue(
        state.multiSelection.start === text.length &&
          state.multiSelection.end === text.length,
        "Chrome multiline caret mismatch",
      );
      assertTrustedInput(state, "multi", text, "Chrome multiline");
      assertUserFocusKept(h.userFront, "Chrome multiline lease restoration");
    });

    await check("chromium_contenteditable_trusted_text", async () => {
      await reset("edit");
      const o = await observed("Chromium content editor");
      const text = "EditableD2-Ω🙂";
      const result = requireSuccess(
        await callText(h.client, o.observationId, text, {
          text_route: "keys",
          foreground: "lease",
        }),
        "Chrome contenteditable",
      );
      full(result, "keys", text);
      const state = await eventually(
        () => evaluate<PageState>("window.__state()"),
        (value) => value.edit === text,
        "Chrome contenteditable text not read back",
      );
      assertTrustedInput(state, "edit", text, "Chrome contenteditable");
      assertUserFocusKept(
        h.userFront,
        "Chrome contenteditable lease restoration",
      );
    });

    const stateText = `${JSON.stringify(await evaluate<PageState>("window.__state()"))}\n`;
    const statePath = resolve(h.privateDirectory, "chromium-state.json");
    await writeFile(statePath, stateText, { mode: 0o600 });
    const evidenceText = await readFile(evidencePath, "utf8");
    return {
      privateSha256: sha256(evidenceText),
      privateText: [
        backgroundText,
        autoText,
        leasedText,
        "ChromeLine1",
        "EditableD2-Ω🙂",
      ],
      public: {
        cases: 5,
        evidenceRows: evidenceText.trim().split("\n").length,
      },
    };
  } finally {
    pageCdp?.close();
    browserCdp?.close();
    try {
      await stopBackgroundApp(chrome, "Chromium D2 fixture");
      await rm(profile, { recursive: true, force: true });
    } finally {
      if (h.userFront.bundleId)
        execFileSync("open", ["-b", h.userFront.bundleId]);
    }
  }
}
