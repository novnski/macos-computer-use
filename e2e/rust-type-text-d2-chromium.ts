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

type DomEvent = {
  type: string;
  id: string;
  trusted: boolean;
  focused: string;
  hasFocus: boolean;
  inputType: string;
  dataUnits: number;
  code: string;
};
type PageState = {
  one: string;
  multi: string;
  edit: string;
  active: string;
  hasFocus: boolean;
  events: DomEvent[];
  oneSelection: { start: number; end: number };
  multiSelection: { start: number; end: number };
};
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
    execFileSync("open", ["-b", h.userFront.bundleId]);
    await eventually(
      () => Promise.resolve(frontmostApp()),
      (front) => front.pid === h.userFront.pid,
      "restore user after Chrome page launch",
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
      const target = element(o, "Chromium one-line input");
      const result = requireSuccess(
        await callText(h.client, o.observationId, backgroundText, {
          text_route: "keys",
          expected_element_id: target.id,
        }),
        "Chrome background keys",
        { observation: o, target },
      );
      let state: PageState | undefined;
      try {
        state = await eventually(
          async () => (state = await evaluate<PageState>("window.__state()")),
          (value) => value.one === backgroundText,
          "Chrome background DOM did not settle",
          2_000,
        );
      } catch {
        state = await evaluate<PageState>("window.__state()").catch(
          () => state,
        );
      }
      const fresh = await observe(h.client, String(chromePid), 2_000, 32).catch(
        () => undefined,
      );
      const freshTarget = fresh?.elements.find((item) =>
        [item.title, item.description].includes("Chromium one-line input"),
      );
      const oneEvents =
        state?.events.filter((event) => event.id === "one") ?? [];
      const eventCount = (type: string) =>
        oneEvents.filter((event) => event.type === type && event.trusted)
          .length;
      const safe = {
        progress: safeTypeMetadata(result),
        domAvailable: state !== undefined,
        domValueUtf16Units: state ? Math.min(state.one.length, 100_000) : null,
        domExactValueMatch: state ? state.one === backgroundText : null,
        domSelectionMatch: state
          ? state.oneSelection.start === backgroundText.length &&
            state.oneSelection.end === backgroundText.length
          : null,
        domActiveInput: state ? state.active === "one" : null,
        domHasFocus: state?.hasFocus ?? null,
        trustedBeforeInput: eventCount("beforeinput"),
        trustedInput: eventCount("input"),
        trustedKeyDown: eventCount("keydown"),
        trustedKeyUp: eventCount("keyup"),
        freshAxAvailable: fresh !== undefined,
        freshAxAppSamePid: fresh ? fresh.app.pid === chromePid : null,
        freshAxAppActive: fresh?.app.active ?? null,
        freshAxTargetFound: freshTarget !== undefined,
        freshAxSameStableId: freshTarget ? freshTarget.id === target.id : null,
        freshAxFocused: freshTarget?.focused ?? null,
        freshAxValueUtf16Units:
          typeof freshTarget?.value === "string"
            ? Math.min(freshTarget.value.length, 100_000)
            : null,
        freshAxRole: ["AXTextField", "AXTextArea", "AXWebArea"].includes(
          freshTarget?.role ?? "",
        )
          ? (freshTarget?.role ?? "[other]")
          : "[other]",
        freshAxValueHashMatch:
          typeof freshTarget?.value === "string"
            ? sha256(freshTarget.value) === sha256(backgroundText)
            : null,
        freshAxSelectionMatch: freshTarget?.selectedTextRange
          ? freshTarget.selectedTextRange.location === backgroundText.length &&
            freshTarget.selectedTextRange.length === 0
          : null,
        freshAxInterventionAvailable: fresh?.intervention?.available ?? null,
        freshAxInterventionRequiresRequery:
          fresh?.intervention?.requiresRequery ?? null,
        freshAxInterventionQuietRemainingMs:
          typeof fresh?.intervention?.quietRemainingMs === "number" &&
          Number.isSafeInteger(fresh.intervention.quietRemainingMs) &&
          fresh.intervention.quietRemainingMs >= 0 &&
          fresh.intervention.quietRemainingMs <= 10_000
            ? fresh.intervention.quietRemainingMs
            : null,
        freshAxInterventionSource: [
          "none",
          "external_process",
          "hardware_or_system",
          "monitor_gap",
        ].includes(fresh?.intervention?.lastSource ?? "")
          ? (fresh?.intervention?.lastSource ?? "[other]")
          : "[other]",
      };
      await writeFile(
        resolve(h.privateDirectory, "chromium-background-keys-readback.json"),
        `${JSON.stringify({
          fixture: state
            ? {
                one: state.one.slice(0, 128),
                oneSelection: state.oneSelection,
                active: state.active,
                hasFocus: state.hasFocus,
                events: state.events.slice(-500),
              }
            : null,
          freshAxTargetValueSha256:
            typeof freshTarget?.value === "string"
              ? sha256(freshTarget.value)
              : null,
          diagnostic: safe,
        })}\n`,
        { mode: 0o600 },
      );
      requireTrue(
        result.typing?.verified === true,
        `Chrome background keys unverified: ${JSON.stringify(safe)}`,
      );
      full(result, "keys", backgroundText);
      requireTrue(
        result.keyRoute?.route === "background_event",
        "Chrome background did not use keys",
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
