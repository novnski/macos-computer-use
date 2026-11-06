// End-to-end structured automation against the bundled Rust app, real helper and fixture CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  data,
  refused,
  structuredHarness,
  until,
} from "./rust-structured-harness.js";

const h = await structuredHarness();
let failure: unknown;
let enrolled = false;
try {
  const connected = await h.native({ method: "session_connected" });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  enrolled = true;
  const permissionDefault = await h.permissions();
  assert.equal(permissionDefault.ok, true);
  assert.equal(permissionDefault.data?.data.automationPrompt, "never");
  execFileSync("defaults", [
    "write",
    h.settings,
    "AutomationPrompt",
    "-string",
    "allow",
  ]);
  assert.equal((await h.permissions()).data?.data.automationPrompt, "allow");
  execFileSync("defaults", [
    "write",
    h.settings,
    "AutomationPrompt",
    "-string",
    "never",
  ]);
  const listed = data(await h.call("shortcuts").reply);
  assert.equal(listed.count, 5);
  assert.equal(listed.fixture, true);
  refused(
    await h.call("shortcut_run", { name: "MCU Ech" }).reply,
    "shortcut_not_found",
  );
  refused(
    await h.call("shortcut_run", { name: "MCU Twin" }).reply,
    "shortcut_ambiguous",
  );
  refused(
    await h.call("shortcut_run", { name: "MCU Echo", text: "a", json: {} })
      .reply,
    "invalid_input",
  );
  refused(
    await h.call("shortcut_run", { name: "MCU Echo", files: ["relative"] })
      .reply,
    "invalid_input",
  );
  const existing = resolve(h.privateDir, "existing.txt");
  await writeFile(existing, "preserve");
  refused(
    await h.call("shortcut_run", { name: "MCU Echo", outputPath: existing })
      .reply,
    "invalid_input",
  );
  assert.equal(await readFile(existing, "utf8"), "preserve");
  const target = { kind: "pid", pid: h.fixture.pid };
  // The existing fixture CLI drives the real structured/shortcut engine path. Preserve a
  // previously accepted native family to prove global invalidation rejects its later ACK.
  const beforeGlobal = await h.native({
    method: "observe",
    target,
    limit: 120,
    maxDepth: 12,
    includeBlockers: false,
    requestWebAccessibility: false,
  });
  assert.equal(beforeGlobal.ok, true, JSON.stringify(beforeGlobal));
  const priorId = beforeGlobal.data?.data.observationId;
  assert.equal(typeof priorId, "string");
  assert.equal(
    (
      await h.native({
        method: "observation_published",
        observationId: priorId,
      })
    ).ok,
    true,
  );
  const echo = data(
    await h.call("shortcut_run", { name: "MCU Echo", text: "hello 🌎" }).reply,
  );
  const stalePublication = await h.native({
    method: "observation_published",
    observationId: priorId,
  });
  assert.equal(
    stalePublication.ok,
    false,
    "global shortcut invalidates the old publication",
  );
  assert.equal(stalePublication.error?.code, "stale_observation");
  const menu = () =>
    h.native({
      method: "menu_invoke",
      target,
      path: ["MCU nonexistent command"],
    });
  refused(await menu(), "observation_required");
  refused(
    await h.native({
      method: "press_key",
      target,
      key: "CMD+Z",
      durationMs: 0,
    }),
    "observation_required",
  );
  // This raw-engine harness stands in for an explicitly accepted client result. A successful
  // internal read alone is not publication: validate its owner-bound ID, then ACK it explicitly.
  const observe = async () => {
    const reply = await h.native({
      method: "observe",
      target,
      limit: 120,
      maxDepth: 12,
      includeBlockers: false,
      requestWebAccessibility: false,
    });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const id = reply.data?.data.observationId;
    assert.equal(typeof id, "string", "exposed raw observe has an ID");
    const published = await h.native({
      method: "observation_published",
      observationId: id,
    });
    assert.equal(published.ok, true, JSON.stringify(published));
    return reply;
  };
  const fresh = await observe();
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(
    (await menu()).error?.code,
    "menu_item_not_found",
    "a fresh observe clears the menu fence",
  );
  assert.equal((echo.output as { text: string }).text, "echo:hello 🌎");
  assert.match((echo.output as { sha256: string }).sha256, /^[a-f0-9]{64}$/);
  const destination = resolve(h.privateDir, "binary.png");
  const binary = data(
    await h.call("shortcut_run", {
      name: h.ids.binary,
      outputPath: destination,
    }).reply,
  );
  assert.equal((binary.output as { kind: string }).kind, "binary");
  assert.ok(existsSync(destination));

  const pre = randomUUID();
  assert.equal(
    data(await h.call("structured_cancel", { runIds: [pre] }).reply)
      .precancelled,
    1,
  );
  refused(
    await h.call("shortcut_run", { name: "MCU Echo", runId: pre }).reply,
    "cancelled",
  );
  const sleep = h.call("shortcut_run", {
    name: "MCU Sleep",
    timeoutMs: 10000,
    runId: randomUUID(),
  });
  await until(async () => existsSync(h.sleeper), Boolean, "shortcut launched");
  const pid = Number(await readFile(h.sleeper, "utf8"));
  const logged = await readFile(h.log, "utf8");
  const runId = sleep.id;
  // Explicit run IDs are independent of transport IDs; use disconnect to exercise peer EOF.
  sleep.disconnect();
  await sleep.reply.catch(() => {});
  await until(
    async () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    },
    Boolean,
    "disconnected shortcut process ended",
  );
  assert.equal(
    (await readFile(h.log, "utf8")).split(`run ${h.ids.sleep}`).length,
    logged.split(`run ${h.ids.sleep}`).length,
    `no replay of ${runId}`,
  );
  const cancelId = randomUUID();
  const active = h.call("shortcut_run", {
    name: "MCU Sleep",
    timeoutMs: 10000,
    runId: cancelId,
  });
  await Bun.sleep(250);
  assert.equal(
    data(await h.call("structured_cancel", { runIds: [cancelId] }).reply)
      .cancelled,
    1,
  );
  refused(await active.reply, "cancelled", "unknown");
  refused(
    await h.call("shortcut_run", { name: "MCU Sleep", timeoutMs: 1000 }).reply,
    "shortcut_timeout",
    "unknown",
  );
  data(
    await h.call("shortcut_run", { name: "MCU Echo", text: "recovery" }).reply,
  );

  const discovered = data(await h.call("app_actions", { app: h.app }).reply);
  assert.equal(discovered.available, true);
  assert.equal((discovered.actions as object[]).length, 1);
  assert.equal(discovered.actionCount, 2);
  assert.match(String(discovered.howToRun), /cannot invoke.*directly/);
  const hidden = data(
    await h.call("app_actions", { app: h.app, includeHidden: true }).reply,
  );
  assert.equal((hidden.actions as object[]).length, 2);
  const real = data(
    await h.call("app_actions", { app: "/System/Applications/Notes.app" })
      .reply,
  );
  assert.equal(typeof real.available, "boolean");
  if (real.available)
    assert.ok(
      (real.actions as object[]).length > 0,
      "representative real app metadata",
    );

  const script = (source: string, extra: Record<string, unknown> = {}) =>
    h.call("script_run", { app: h.app, script: source, ...extra }).reply;
  refused(
    await script('tell application "Finder" to get name'),
    "script_target_refused",
  );
  refused(
    await script('do shell script "echo unsafe"'),
    "script_construct_refused",
  );
  refused(
    await script('use framework "Foundation"\nreturn 1'),
    "script_construct_refused",
  );
  refused(
    await script(
      'property process : "Finder"\nreturn application process of me',
    ),
    "script_construct_refused",
  );
  refused(
    await script('Application("Finder").name()', { language: "javascript" }),
    "script_target_refused",
  );
  refused(
    await script('ObjC.import("Foundation")', { language: "javascript" }),
    "script_construct_refused",
  );
  refused(
    await script('({})["constr" + "uctor"]', { language: "javascript" }),
    "script_construct_refused",
  );
  const local = data(await script("return 42"));
  refused(await menu(), "observation_required");
  const stale = await h.native({
    method: "press",
    observationId: fresh.data?.data.observationId,
    elementId: "retired-element",
  });
  assert.equal(
    stale.error?.code,
    "stale_observation",
    "scripts retire prior element authority",
  );
  assert.equal((await observe()).ok, true);
  assert.equal((await menu()).error?.code, "menu_item_not_found");
  assert.equal((local.result as { value: number }).value, 42);
  const runner = local.runner as {
    path: string;
    bundleId: string;
    grants: { accessibility: boolean; screenRecording: boolean };
  };
  assert.equal(runner.bundleId, "dev.novnski.macos-computer-use.scripts");
  assert.deepEqual(runner.grants, {
    accessibility: false,
    screenRecording: false,
  });
  assert.ok(
    !runner.path.includes("Worker.app/Contents/Helpers"),
    "helper is outside privileged bundle",
  );
  const jxa = data(await script("1 + 2", { language: "javascript" }));
  assert.equal((jxa.result as { value: number }).value, 3);
  const activate = data(
    await script(
      'tell application id "dev.novnski.macos-computer-use.fixture.rust-structured" to activate',
    ),
  );
  assert.ok(
    activate.activationSkipped,
    "script activation is suppressed without losing the remaining script",
  );
  type Events = { delivered: number; addressTypes: string[] };
  // AppleScript answers an application's name itself, so no event reaches the send hook and the
  // run must not claim one: macOS 27 reported this name with no address type at all.
  const named = data(
    await script(
      `tell application id "dev.novnski.macos-computer-use.fixture.rust-structured" to get name`,
    ),
  );
  assert.equal(
    (named.result as { value: string }).value,
    "Rust Structured Fixture",
  );
  assert.deepEqual(named.events, {
    ...(named.events as Events),
    delivered: 0,
    addressTypes: [],
  });
  // `properties` has no local answer: this Apple Event must address the app through the hook.
  const event = await script(
    `tell application id "dev.novnski.macos-computer-use.fixture.rust-structured" to get properties`,
  );
  const events = (
    event.ok
      ? data(event).events
      : refused(event, "automation_permission_required").events
  ) as Events;
  assert.ok(events.addressTypes.length > 0, JSON.stringify(events));
  if (event.ok) assert.ok(events.delivered > 0, JSON.stringify(events));
  else assert.equal(events.delivered, 0, JSON.stringify(events));
  refused(
    await script("delay 5\nreturn 1", { timeoutMs: 300 }),
    "script_timeout",
  );
  data(await script("return 43"));
  const scriptId = randomUUID();
  const long = h.call("script_run", {
    app: h.app,
    script: "delay 10\nreturn 1",
    runId: scriptId,
    timeoutMs: 15000,
  });
  await Bun.sleep(1000);
  data(await h.call("structured_cancel", { runIds: [scriptId] }).reply);
  refused(await long.reply, "cancelled");
  data(await script("return 44"));

  await writeFile(h.operator, JSON.stringify({ action: "pause" }));
  await Bun.sleep(500);
  refused(await script("return 45"), "operator_paused");
  await writeFile(h.operator, JSON.stringify({ action: "resume" }));
  await Bun.sleep(500);
  const plist = resolve(h.privateDir, "blocked.plist");
  await writeFile(
    plist,
    `<?xml version="1.0"?><plist version="1.0"><dict><key>InterfaceSettings</key><dict><key>blockedApps</key><array><dict><key>key</key><string>dev.novnski.macos-computer-use.fixture.rust-structured</string><key>name</key><string>Rust Structured Fixture</string></dict></array></dict></dict></plist>`,
  );
  execFileSync("defaults", ["import", h.settings, plist]);
  await Bun.sleep(1200);
  const blocked = await script("return 46");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.code, "consent_denied");
} catch (error) {
  failure = error;
} finally {
  if (enrolled) {
    try {
      const disconnected = await h.native({ method: "session_disconnected" });
      assert.equal(disconnected.ok, true, JSON.stringify(disconnected));
    } catch (error) {
      failure ??= error;
    }
  }
  await h.finish(failure);
}
if (failure) throw failure;
