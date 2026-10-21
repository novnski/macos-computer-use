// Native AppKit D2 contract against a separate VM fixture. No submitted text enters the verdict.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertUserFocusKept,
  type BackgroundApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  callText,
  type D2Context,
  element,
  eventually,
  type Observation,
  observe,
  requireRefusal,
  requireSuccess,
  requireTrue,
  requireUnverified,
  type TypeResult,
} from "./rust-type-text-d2-core.js";
import { privateCheck } from "./rust-type-text-d2-evidence.js";
import { runNativeExtra } from "./rust-type-text-d2-native-extra.js";
import { signForTests } from "./sign.js";

type KeyEvent = {
  kind: "down" | "up";
  keyCode: number;
  active: boolean;
  flags: number;
};
type State = {
  pid: number;
  active: boolean;
  commandRevision: number;
  focus: string;
  field: string;
  next: string;
  multi: string;
  grid1: string;
  grid2: string;
  row?: string[];
  secureUnchanged: boolean;
  checkbox: boolean;
  canvasKeys: string;
  tabs: number;
  returns: number;
  keyEvents: KeyEvent[];
};
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const count = (state: State, kind: KeyEvent["kind"], keyCode?: number) =>
  state.keyEvents.filter(
    (event) =>
      event.kind === kind &&
      (keyCode === undefined || event.keyCode === keyCode),
  ).length;
const full = (result: TypeResult, route: string, text: string) => {
  const typing = result.typing;
  requireTrue(
    typing?.route === route && typing.verified === true,
    `unverified ${route} delivery`,
  );
  requireTrue(
    typing.totalUtf16Units === text.length &&
      typing.postedUtf16Units === text.length &&
      typing.confirmedUtf16Units === text.length,
    `wrong ${route} UTF-16 progress`,
  );
};

export async function runNativeTypeTextD2(h: D2Context) {
  const statePath = resolve(h.privateDirectory, "native-state.json");
  const evidencePath = resolve(h.privateDirectory, "native-evidence.jsonl");
  const appDir = resolve(h.artifact, "Rust Type Text Keys Fixture.app");
  const binary = resolve(appDir, "Contents/MacOS/rust-type-text-keys-fixture");
  const bundleId = "dev.novnski.macos-computer-use.fixture.rust-type-text-keys";
  const injector = resolve(h.privateDirectory, "external-input");
  const unicode = `D2-${Date.now()}-A🙂e\u0301Ω`.repeat(6);
  const rejected = `D2-SECURE-${Date.now()}`;
  let fixture: BackgroundApp | undefined;
  await mkdir(resolve(appDir, "Contents/MacOS"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/RustTypeTextKeysFixture.swift",
      "-o",
      binary,
    ],
    { cwd: h.root, stdio: "inherit" },
  );
  execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
    cwd: h.root,
    stdio: "inherit",
  });
  await writeFile(
    resolve(appDir, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Type Text Keys Fixture</string><key>CFBundleExecutable</key><string>rust-type-text-keys-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  signForTests(appDir);
  const readState = async (): Promise<State> =>
    JSON.parse(await readFile(statePath, "utf8"));
  const check = privateCheck(h.check, readState, evidencePath);
  const command = async (text: string) => {
    const revision = (await readState()).commandRevision;
    await writeFile(`${statePath}.cmd`, text);
    return eventually(
      readState,
      (state) => state.commandRevision > revision,
      "native command not applied",
    );
  };
  const reset = async (focus: string) => {
    await command("clear");
    await command(`focus ${focus}`);
    await eventually(
      readState,
      (state) => state.focus === focus,
      `native focus ${focus}`,
    );
  };
  const observed = async (name: string): Promise<Observation> => {
    const state = await readState();
    return eventually(
      () => observe(h.client, bundleId, 300, 12),
      (value) =>
        value.app.pid === state.pid &&
        value.elements.some((item) => item.description === name),
      `native ${name} observation`,
    );
  };
  const type = (
    o: Observation,
    text: string,
    options: Record<string, unknown> = {},
    signal?: AbortSignal,
  ) => callText(h.client, o.observationId, text, options, signal);
  try {
    fixture = await launchInBackground(appDir, [statePath], async () =>
      existsSync(statePath) ? (await readState()).pid : undefined,
    );
    assertUserFocusKept(h.userFront, "native D2 fixture launch");

    await check("native_keys_unicode_chunks_background", async () => {
      await reset("field");
      const o = await observed("Primary one-line field");
      const result = requireSuccess(
        await type(o, unicode, {
          text_route: "keys",
          expected_element_id: element(o, "Primary one-line field").id,
        }),
        "Unicode key chunks",
      );
      full(result, "keys", unicode);
      requireTrue(
        result.keyRoute?.route === "background_event",
        "Unicode did not use background keys",
      );
      requireTrue(
        result.typing?.segmentsPosted === 1,
        "Unicode run was unexpectedly split",
      );
      const state = await eventually(
        readState,
        (value) => value.field === unicode,
        "Unicode did not land once",
      );
      requireTrue(
        count(state, "down") >= 2 &&
          count(state, "down") === count(state, "up"),
        "Unicode chunks were missing or unbalanced",
      );
      requireTrue(
        state.keyEvents.every((event) => !event.active),
        "background typing activated fixture",
      );
      assertUserFocusKept(h.userFront, "background Unicode typing");
    });

    await check("native_explicit_ax_value_literal_controls", async () => {
      for (const [route, text] of [
        ["accessibility", "AX-Literal\tLine\n"],
        ["value", "Value-Literal\tLine\n"],
        ["value", "Value-CR\r\nLine"],
      ] as const) {
        await reset("multi");
        const o = await observed("Multiline editor");
        const result = requireSuccess(
          await type(o, text, { text_route: route }),
          `${route} literal controls`,
        );
        full(result, route, text);
        const state = await eventually(
          readState,
          (value) => value.multi === text,
          `${route} literal controls did not land`,
        );
        requireTrue(
          state.keyEvents.length === 0,
          `${route} literal route posted physical keys`,
        );
      }
    });

    await check("native_one_line_interior_return_refused", async () => {
      await reset("field");
      const o = await observed("Primary one-line field");
      requireRefusal(
        await type(o, "ab\ncd", { text_route: "keys" }),
        "invalid_input",
        "refused",
      );
      const state = await readState();
      requireTrue(
        state.field === "" && state.keyEvents.length === 0,
        "interior Return dispatched before refusal",
      );
    });

    await check("native_one_line_trailing_return", async () => {
      await reset("field");
      const o = await observed("Primary one-line field");
      const text = "Done\n";
      const result = requireSuccess(
        await type(o, text, { text_route: "keys" }),
        "trailing Return",
      );
      const typing = requireUnverified(result, "trailing Return");
      requireTrue(
        typing.route === "keys_fields",
        "trailing Return did not use field keys",
      );
      requireTrue(
        typing.totalUtf16Units === text.length &&
          typing.postedUtf16Units === text.length &&
          typing.confirmedUtf16Units === text.length - 1 &&
          typing.controlKeysPosted === 1,
        "trailing Return progress claimed the unobservable submit effect",
      );
      requireTrue(
        /^[a-z][a-z0-9_]*$/.test(result.postReadError ?? ""),
        "trailing Return reason was not static",
      );
      const state = await eventually(
        readState,
        (value) => value.field === "Done" && value.returns === 1,
        "trailing Return not submitted",
      );
      requireTrue(
        count(state, "down", 36) === 1 && count(state, "up", 36) === 1,
        "Return key not delivered once",
      );
    });

    await check("native_tab_moves_to_next_editable", async () => {
      await reset("field");
      await command("tab-to next");
      const o = await observed("Primary one-line field");
      const text = "ab\tcd";
      const result = requireSuccess(
        await type(o, text, { text_route: "keys" }),
        "one-line Tab",
      );
      full(result, "keys_fields", text);
      requireTrue(
        (result.typing?.focusTransitions ?? 0) >= 1,
        "Tab transition not confirmed",
      );
      const state = await eventually(
        readState,
        (value) => value.field === "ab" && value.next === "cd",
        "Tab did not split fields",
      );
      requireTrue(
        state.tabs === 1 && state.focus === "next",
        "Tab focus did not settle on next field",
      );
      requireTrue(
        count(state, "down", 48) === 1 && count(state, "up", 48) === 1,
        "Tab key not delivered once",
      );
    });

    await runNativeExtra({
      h: { ...h, check },
      command,
      reset,
      observed,
      type,
      readState,
    });

    await check("native_multiline_return_and_literal_tab", async () => {
      await reset("multi");
      const o = await observed("Multiline editor");
      const text = "line1\nline2\tend";
      const result = requireSuccess(
        await type(o, text, { text_route: "keys" }),
        "multiline controls",
      );
      full(result, "keys_lines", text);
      const state = await eventually(
        readState,
        (value) => value.multi === text,
        "multiline Return/Tab did not land",
      );
      requireTrue(
        count(state, "down", 36) === 1,
        "multiline Return was not a key",
      );
      requireTrue(
        count(state, "down", 48) === 0,
        "multiline Tab moved focus instead of inserting text",
      );
    });

    await check("native_keys_normalize_crlf_and_cr", async () => {
      await reset("multi");
      const o = await observed("Multiline editor");
      const result = requireSuccess(
        await type(o, "A\r\nB\rC", { text_route: "keys" }),
        "normalized line endings",
      );
      requireTrue(
        result.typing?.route === "keys_lines" &&
          result.typing.verified === true,
        "normalized lines unverified",
      );
      requireTrue(
        result.typing.controlKeysPosted === 2,
        "CRLF/CR did not normalize to two Returns",
      );
      const state = await eventually(
        readState,
        (value) => value.multi === "A\nB\nC",
        "CRLF/CR normalization did not land",
      );
      requireTrue(
        !state.multi.includes("\r") && count(state, "down", 36) === 2,
        "literal CR leaked to TextView",
      );
    });

    await check("native_grid_interior_return_exception", async () => {
      await reset("grid1");
      const o = await observed("Grid cell 1");
      const text = "g1\ng2";
      const result = requireSuccess(
        await type(o, text, { text_route: "keys" }),
        "grid Return",
      );
      full(result, "keys_fields", text);
      const state = await eventually(
        readState,
        (value) => value.grid1 === "g1" && value.grid2 === "g2",
        "grid Return did not advance",
      );
      requireTrue(
        state.returns === 1 && state.focus === "grid2",
        "grid focus did not settle",
      );
      requireTrue(count(state, "down", 36) === 1, "grid Return key missing");
    });

    for (const [target, expected] of [
      ["secure", "secure_field"],
      ["checkbox", "focus_unconfirmed"],
      ["none", "focus_not_moved"],
    ] as const)
      await check(`native_tab_stops_at_${target}`, async () => {
        await reset("field");
        await command(`tab-to ${target}`);
        const o = await observed("Primary one-line field");
        const result = requireSuccess(
          await type(o, "prefix\tsuffix", { text_route: "keys" }),
          `Tab into ${target}`,
        );
        const typing = requireUnverified(result, `Tab into ${target}`);
        requireTrue(
          result.postReadError === expected,
          `Tab into ${target} returned wrong reason`,
        );
        requireTrue(
          (typing.postedUtf16Units ?? 0) < (typing.totalUtf16Units ?? 0),
          `Tab into ${target} posted suffix`,
        );
        const state = await eventually(
          readState,
          (value) => value.field === "prefix" && value.tabs === 1,
          `Tab into ${target} did not deliver prefix`,
        );
        requireTrue(
          state.secureUnchanged &&
            !state.checkbox &&
            state.next === "" &&
            !state.field.includes("suffix"),
          `Tab into ${target} leaked suffix`,
        );
      });

    await check("native_canvas_key_fallback_unverified", async () => {
      await reset("canvas");
      const o = await observed("Typing canvas");
      const result = requireSuccess(
        await type(o, "CanvasD2", { text_route: "keys" }),
        "canvas key fallback",
      );
      requireUnverified(result, "canvas key fallback");
      requireTrue(result.typing?.route === "keys", "canvas did not use keys");
      const state = await eventually(
        readState,
        (value) => value.canvasKeys === "CanvasD2",
        "canvas key fallback not delivered",
      );
      requireTrue(count(state, "down") > 0, "canvas got no key events");
    });

    await check("native_foreground_lease_and_restore", async () => {
      await reset("field");
      const deniedObservation = await observed("Primary one-line field");
      requireRefusal(
        await type(deniedObservation, "LeaseD2", { foreground: "lease" }),
        "foreground_blocked_by_policy",
        "refused",
      );
      requireTrue((await readState()).field === "", "denied lease wrote text");
      await h.operatorCommand({
        action: "set_foreground_policy",
        mode: "always",
        idle_seconds: 30,
      });
      await eventually(
        h.operatorStatus,
        (value) =>
          (value.foregroundPolicy as { mode?: string } | undefined)?.mode ===
          "always",
        "foreground policy not active",
      );
      const o = await observed("Primary one-line field");
      const result = requireSuccess(
        await type(o, "LeaseD2", { foreground: "lease" }),
        "foreground lease typing",
      );
      full(result, "keys", "LeaseD2");
      requireTrue(
        result.keyRoute?.route === "foreground_session",
        "auto lease did not choose keys",
      );
      requireTrue(
        result.foregroundLease?.restored === true &&
          result.foregroundLease.previousPid === h.userFront.pid,
        "foreground lease was not restored",
      );
      const state = await eventually(
        readState,
        (value) => value.field === "LeaseD2",
        "leased text not delivered",
      );
      requireTrue(
        state.keyEvents.some((event) => event.active),
        "lease had no active key delivery",
      );
      assertUserFocusKept(h.userFront, "native text lease restoration");
      const invalid = await type(
        await observed("Primary one-line field"),
        "x",
        { foreground: "lease", text_route: "value" },
      );
      requireRefusal(invalid, "invalid_input", "refused");
    });

    await check("native_intervention_refuses_before_keys", async () => {
      await reset("field");
      const o = await observed("Primary one-line field");
      execFileSync(injector, [String(fixture?.pid), "control"]);
      const interrupted = await eventually(
        () => observe(h.client, bundleId, 300, 12),
        (value) =>
          (value.intervention as { lastSource?: string } | undefined)
            ?.lastSource === "external_process",
        "external intervention not observed",
      );
      requireTrue(
        interrupted.app.pid === fixture?.pid,
        "intervention observed wrong PID",
      );
      requireRefusal(
        await type(interrupted, "NoInterventionWrite", { text_route: "keys" }),
        "user_interaction_active",
        "refused",
      );
      requireTrue(
        (await readState()).field === "" &&
          (await readState()).keyEvents.length === 0,
        "intervention posted own keys",
      );
      requireTrue(
        o.observationId !== interrupted.observationId,
        "intervention did not refresh observation",
      );
    });

    await check("native_key_cancellation_has_no_replay", async () => {
      await reset("field");
      await command("stall-key 7000");
      const o = await observed("Primary one-line field");
      const controller = new AbortController();
      const pending = type(
        o,
        "CancelD2",
        { text_route: "keys" },
        controller.signal,
      ).then(
        () => "unexpected_success",
        (error: unknown) => String(error),
      );
      await eventually(
        async () => existsSync(`${statePath}.key-stall-started`),
        Boolean,
        "key stall did not begin",
      );
      controller.abort();
      const cancellation = await pending;
      requireTrue(
        /abort|cancel/i.test(cancellation),
        "cancellation was not reported",
      );
      const state = await eventually(
        readState,
        (value) =>
          count(value, "down") >= 1 &&
          count(value, "down") === count(value, "up"),
        "cancelled key was not released",
        12_000,
      );
      requireTrue(
        count(state, "down") <= 1 && count(state, "up") <= 1,
        "cancelled text replayed after stall",
      );
    });

    await check("native_target_exit_during_keys", async () => {
      await reset("field");
      await command("exit-next-key");
      const o = await observed("Primary one-line field");
      requireRefusal(
        await type(o, rejected, { text_route: "keys" }),
        "app_terminated",
        "unknown",
      );
      await Promise.race([
        fixture?.exited ?? Promise.resolve(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("target exit not observed")),
            5_000,
          ),
        ),
      ]);
      requireTrue(
        existsSync(`${statePath}.key-exit-started`),
        "target exit hook did not run",
      );
    });

    const stateText = await readFile(statePath, "utf8");
    const evidenceText = await readFile(evidencePath, "utf8");
    return {
      privateSha256: sha256(evidenceText),
      privateText: [
        unicode,
        rejected,
        "locked-secret",
        "NoInterventionWrite",
        "Before🙂",
        "AfterΩ",
        "LeaseD2",
        "CanvasD2",
        "Value-CR",
      ],
      public: {
        cases: 18,
        evidenceRows: evidenceText.trim().split("\n").length,
        keyEvents: (JSON.parse(stateText) as State).keyEvents.length,
      },
    };
  } finally {
    fixture?.kill();
    await Promise.race([
      fixture?.exited ?? Promise.resolve(),
      new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
    ]);
    if (h.userFront.bundleId)
      execFileSync("open", ["-b", h.userFront.bundleId]);
  }
}
