import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
// The core profile's public tool names, in their publication order. macos_activate_app is the
// only way to leave an app in front when the user's policy allows it (docs/features/tool-loop.md,
// section 11n).
import coreToolNames from "./fixtures/public-core-tool-names.json" with {
  type: "json",
};
import { launchInBackground } from "./focus-guard.js";
import { pairingEvidence } from "./perception-pairing.js";
import { imageOf, until } from "./perception-support.js";
import { stageTestWorker } from "./test-worker.js";
export async function phase1(suiteContext: {
  fixture: typeof import("./perception.js").fixture;
  fixtureApp: typeof import("./perception.js").fixtureApp;
  statePath: typeof import("./perception.js").statePath;
  fixtureState: typeof import("./perception.js").fixtureState;
  root: typeof import("./perception.js").root;
  connect: typeof import("./perception.js").connect;
  sessions: typeof import("./perception.js").sessions;
  catalog: typeof import("./perception.js").catalog;
  common: typeof import("./perception.js").common;
  command: typeof import("./perception.js").command;
  ok: typeof import("./perception.js").ok;
  status: typeof import("./perception.js").status;
  blockedReason: typeof import("./perception.js").blockedReason;
  check: typeof import("./perception.js").check;
  fails: typeof import("./perception.js").fails;
  refusesToStart: typeof import("./perception.js").refusesToStart;
  measure: typeof import("./perception.js").measure;
  app: typeof import("./perception.js").app;
  textOf: typeof import("./perception.js").textOf;
  observe: typeof import("./perception.js").observe;
}) {
  const {
    fixtureApp,
    statePath,
    fixtureState,
    root,
    connect,
    sessions,
    catalog,
    common,
    command,
    ok,
    check,
    fails,
    refusesToStart,
    measure,
    app,
    textOf,
    observe,
  } = suiteContext;

  suiteContext.fixture = await launchInBackground(
    fixtureApp,
    [statePath],
    async () => (await fixtureState()).pid,
  );
  const baseline = process.env.MACOS_COMPUTER_USE_BASELINE;
  if (baseline) {
    const baselineRoot = resolve(root, baseline);
    assert.ok(
      existsSync(resolve(baselineRoot, "dist/server.js")),
      `${baselineRoot} has no dist/server.js`,
    );
    delete process.env.MACOS_COMPUTER_USE_APP_PATH;
    await stageTestWorker(baselineRoot);
    const before = await connect(resolve(baselineRoot, "dist/server.js"));
    sessions.push(before);
    await catalog(before, "before");
    await common(before, "before", "default");
    await command("resize 1280 800");
    await Bun.sleep(800);
    await common(before, "before", "large");
    await command("resize 680 640");
    await Bun.sleep(800);
    await before.client.close();
    sessions.pop();
    // A worker keeps the code it started with; let it exit before the next build is staged.
    await Bun.sleep(1000);
  }
  delete process.env.MACOS_COMPUTER_USE_APP_PATH;
  await stageTestWorker(root);
  const server = resolve(root, "dist/server.js");
  const after = await connect(server);
  sessions.push(after);
  const permissions = (await ok(after, "macos_permissions")).structured
    ?.data as Record<string, unknown>;
  if (permissions.screenRecording !== true) {
    suiteContext.status = "blocked";
    suiteContext.blockedReason =
      "Screen Recording is not granted to the staged worker; captures cannot be verified.";
    throw new Error(suiteContext.blockedReason);
  }

  await pairingEvidence({
    session: after,
    app,
    fixtureState,
    command,
    until,
    ok,
    fails,
    check,
    imageOf,
  });

  // Profiles and schema size.
  const full = await catalog(after, "after full");
  check(
    "full profile publishes macos_find and macos_zoom",
    full.entry.names.includes("macos_find") &&
      full.entry.names.includes("macos_zoom"),
    full.entry.names,
  );
  const click = full.tools.find((tool) => tool.name === "macos_click");
  check(
    "shortened action descriptions keep the safety contract",
    /not verified/.test(click?.description ?? "") &&
      /never replay/.test(click?.description ?? "") &&
      JSON.stringify(click?.inputSchema).includes(
        "foreground_blocked_by_policy",
      ),
    click?.description,
  );
  // "" is an unset profile: the default must be core.
  for (const profile of ["core", ""] as const) {
    const session = await connect(server, {
      MACOS_COMPUTER_USE_TOOL_PROFILE: profile,
    });
    sessions.push(session);
    const label = profile || "default";
    const { entry, tools } = await catalog(session, `after ${label}`);
    check(
      `${label} profile publishes exactly its tools`,
      JSON.stringify(entry.names) === JSON.stringify([...coreToolNames].sort()),
      entry.names,
    );
    // The default publishes short descriptions and everyday arguments only.
    const click = tools.find((tool) => tool.name === "macos_click");
    const published = Object.keys(
      (click?.inputSchema as { properties?: object } | undefined)?.properties ??
        {},
    );
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    check(
      `${label} profile publishes slim definitions under 10 KB`,
      tools.every((tool) => !tool.outputSchema) &&
        published.includes("elementId") &&
        !published.includes("pointerRoute") &&
        bytes < 10_000,
      { published, bytes },
    );
    if (profile === "core") {
      // A real read through the published arguments, then one through an unpublished one.
      const seen = await observe(session, { filter: "interactive", limit: 20 });
      const found = await ok(session, "macos_find", { app, role: "AXButton" });
      const detailed = await observe(session, { limit: 5, format: "json" });
      check(
        "core observes and finds through its slim schema",
        typeof seen.state.observationId === "string" &&
          found.isError === false &&
          typeof detailed.state.observationId === "string",
        { seen: seen.state.observationId, found: found.structured },
      );
      // format is valid but unpublished here: calls still validate against the full schema.
      const none = await fails(session, "macos_zoom", {
        imageRegion: { x: 0, y: 0, width: 10, height: 10 },
        format: "png",
      });
      check(
        "zoom with an unpublished argument, without a screenshot, is no_capture",
        none.code === "no_capture",
        none,
      );
    }
    await session.client.close();
    sessions.pop();
  }
  const retired = await refusesToStart(
    { MACOS_COMPUTER_USE_TOOL_PROFILE: "js-only" },
    "js-only is unavailable",
  );
  check(
    "the retired js-only profile is refused",
    retired.refused,
    retired.stderr,
  );
  const bogus = await refusesToStart(
    { MACOS_COMPUTER_USE_TOOL_PROFILE: "everything" },
    "MACOS_COMPUTER_USE_TOOL_PROFILE must be",
  );
  check(
    "an unknown profile stops the server with the valid values",
    bogus.refused &&
      ["core", "full"].every((name) => bogus.stderr.includes(name)),
    bogus.stderr,
  );

  // One result form per call (MACOS_COMPUTER_USE_STRUCTURED_CONTENT=off), for clients that forward
  // only structuredContent (Codex) or the whole result (an Executor script).
  const single = await connect(server, {
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "off",
  });
  sessions.push(single);
  const offCatalog = await catalog(single, "after full, structuredContent off");
  const offPermissions = await measure(
    single,
    "after-off",
    "permissions",
    "macos_permissions",
    {},
  );
  const offObserve = await measure(
    single,
    "after-off",
    "observe default",
    "macos_observe",
    { app },
  );
  const offPaired = await measure(
    single,
    "after-off",
    "observe+screenshot default",
    "macos_observe",
    { app, includeScreenshot: true },
  );
  const offOcr = await ok(single, "macos_observe", { app, text: "ocr" });
  const offFind = await measure(
    single,
    "after-off",
    "find Increment",
    "macos_find",
    { app, role: "button", title: "Increment" },
  );
  const offError = await single.call("macos_click", {
    observationId: "00000000-0000-0000-0000-000000000000",
    elementId: "1",
  });
  check(
    "structuredContent off publishes no output schemas and returns one form",
    offCatalog.tools.every((tool) => tool.outputSchema === undefined) &&
      [offPermissions, offObserve, offPaired, offFind].every(
        (entry) => entry.reply.structured === undefined,
      ) &&
      (JSON.parse(textOf(offPermissions.reply)) as { ok: boolean }).ok ===
        true &&
      textOf(offObserve.reply).includes('AXButton "Increment"') &&
      offPaired.reply.content.some((item) => item.type === "image") &&
      textOf(offPaired.reply).includes("screenshot window") &&
      offOcr.structured === undefined &&
      /OCR .*\n\[t[^\]]+\] @/.test(textOf(offOcr)) &&
      textOf(offOcr).includes('"Increment"') &&
      offOcr.content.filter((item) => item.type === "text").length === 1 &&
      !offOcr.content.some((item) => item.type === "image") &&
      textOf(offFind.reply).includes("1 of 1 matches"),
    {
      schemas: offCatalog.tools.filter((tool) => tool.outputSchema).length,
      observe: textOf(offObserve.reply).slice(0, 200),
    },
  );
  check(
    "structuredContent off keeps the JSON error with its code in the text",
    offError.isError &&
      offError.structured === undefined &&
      textOf(offError).includes('"code":"stale_observation"'),
    offError.content,
  );
  await single.call("turn_ended", {});
  await single.client.close();
  sessions.pop();
  for (const [name, value] of [
    ["MACOS_COMPUTER_USE_STRUCTURED_CONTENT", "sometimes"],
    ["MACOS_COMPUTER_USE_IMAGE_OUTPUT", "carrier-pigeon"],
  ]) {
    const bad = await refusesToStart(
      { [name]: value },
      `${name} must be one of`,
    );
    check(`an unknown ${name} value stops the server`, bad.refused, bad.stderr);
  }

  // Shape by client (auto): Codex is served one form with its images; Claude Code keeps both.
  const shapeWindow = (await observe(after)).state.windows[0].windowId;
  const codex = await connect(server, {}, { name: "codex-mcp-client" });
  sessions.push(codex);
  const codexCatalog = await catalog(codex, "after full, as Codex (auto)");
  const codexPermissions = await measure(
    codex,
    "after-codex",
    "permissions",
    "macos_permissions",
    {},
  );
  const codexObserve = await measure(
    codex,
    "after-codex",
    "observe default",
    "macos_observe",
    { app },
  );
  const codexPaired = await measure(
    codex,
    "after-codex",
    "observe+screenshot default",
    "macos_observe",
    { app, includeScreenshot: true },
  );
  await measure(
    codex,
    "after-codex",
    "screenshot default",
    "macos_screenshot",
    {
      app,
      windowId: shapeWindow,
    },
  );
  await measure(codex, "after-codex", "find Increment", "macos_find", {
    app,
    role: "button",
    title: "Increment",
  });
  check(
    "Codex (auto) gets no output schemas and one form per result, images included",
    codexCatalog.tools.every((tool) => tool.outputSchema === undefined) &&
      [codexPermissions, codexObserve, codexPaired].every(
        (entry) => entry.reply.structured === undefined,
      ) &&
      codexPaired.reply.content.some((item) => item.type === "image") &&
      (JSON.parse(textOf(codexPermissions.reply)) as { ok: boolean }).ok,
    { schemas: codexCatalog.tools.filter((tool) => tool.outputSchema).length },
  );
  await codex.client.close();
  sessions.pop();
  return { server, after, shapeWindow };
}
