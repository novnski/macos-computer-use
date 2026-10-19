// Repeat: bun run build && "$HOME/Library/Application Support/macos-computer-use/e2e-lock.sh" bun e2e/native-actions.ts
// Typing safeguards, focused targets, drag paths, hover, context menus and quitting through the
// real MCP server and an isolated worker daemon, against e2e/NativeActionsFixture.swift
// (docs/features/native-actions.md). Background only: nothing is activated. Preference writes
// touch only the fixture's own domain. Writes artifacts/native-actions-<timestamp>/result.json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  type FrontmostApp,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(
  root,
  `artifacts/native-actions-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
await mkdir(dir, { recursive: true });
const socket = socketPath();
const workerApp = await stageTestWorker(root);
const fixtureApp = resolve(root, "build/Native Actions Fixture.app");
const domain = "dev.novnski.macos-computer-use.fixture.native-actions";
const journalDir = resolve(
  homedir(),
  "Library/Application Support/macos-computer-use/substitutions",
);
const statePath = resolve(dir, "fixture-state.json");

await mkdir(`${fixtureApp}/Contents/MacOS`, { recursive: true });
await writeFile(
  `${fixtureApp}/Contents/Info.plist`,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${domain}</string><key>CFBundleName</key><string>Native Actions Fixture</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "-framework",
    "WebKit",
    "e2e/NativeActionsFixture.swift",
    "-o",
    `${fixtureApp}/Contents/MacOS/native-actions-fixture`,
  ],
  { cwd: root, stdio: "pipe" },
);
signForTests(fixtureApp);
// Input from another process, as e2e/intervention.ts sends it (never hardware input).
const injector = resolve(dir, "external-input");
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "pipe",
});
signForTests(injector);

type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  bounds?: { x: number; y: number; width: number; height: number };
};
type Observation = { observationId: string; elements: Element[] };
type FixtureEvent = Record<string, unknown> & {
  kind: string;
  active: boolean;
  t: number;
};
type FixtureState = {
  pid: number;
  role: string;
  active: boolean;
  events: FixtureEvent[];
  alertShown: boolean;
  formWindow?: boolean;
  row?: string[];
  replacer?: boolean;
  replaced?: boolean;
  follow: string;
  explicit: string;
  field: string;
  prefilled: string;
  canvasKeys: string;
  secureUnchanged: boolean;
  checkbox?: boolean;
  followFlags: Record<string, boolean>;
  explicitFlags: Record<string, boolean>;
  freshViewFlags: Record<string, boolean>;
  spellChecker: Record<string, boolean>;
  web: { ta?: string; ce?: string; hovered?: boolean; focused?: string };
  focus?: string;
  mainWindowNumber?: number;
  coverWindowNumber?: number;
};
type Reply = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};

const checks: {
  name: string;
  ok: boolean;
  detail?: unknown;
  error?: string;
}[] = [];
const calls: Record<string, unknown>[] = [];
const substitutionTable: Record<string, unknown>[] = [];
const hoverTable: Record<string, unknown>[] = [];
const contextMenuTable: Record<string, unknown>[] = [];
const typingRows: Record<string, unknown>[] = [];
const menuInputTable: Record<string, unknown>[] = [];
/** The user's own input that interrupted a section-7 menu case (the case then ran once more). */
const hardwareInterruptions: Record<string, unknown>[] = [];
const unverified: string[] = [];
// --only=<text>: run only the checks whose name contains it (the fixture setup always runs).
const only = process.argv.find((item) => item.startsWith("--only="))?.slice(7);
async function check(name: string, body: () => Promise<unknown>) {
  if (only && !name.includes(only) && !name.startsWith("user focus kept")) {
    checks.push({ name, ok: true, detail: { skipped: `--only=${only}` } });
    return;
  }
  try {
    checks.push({ name, ok: true, detail: await body() });
  } catch (error) {
    checks.push({
      name,
      ok: false,
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
}
const statePaths = new Map<string, string>([["main", statePath]]);
const state = async (which = "main"): Promise<FixtureState> =>
  JSON.parse(await readFile(statePaths.get(which) ?? statePath, "utf8"));
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!matches(value)) {
    if (Date.now() > end)
      throw new Error(
        `Timed out: ${label}: ${JSON.stringify(value).slice(0, 2000)}`,
      );
    await Bun.sleep(50);
    value = await read();
  }
  return value;
}
/** Sends a fixture command and waits until the fixture ran it: it deletes the .cmd file before
 * running the lines in the same main-thread turn, then writes its state (every 0.1 s). */
const fixtureCommand = async (text: string, which = "main") => {
  const path = statePaths.get(which) ?? statePath;
  await writeFile(`${path}.cmd`, text);
  await until(
    async () => existsSync(`${path}.cmd`),
    (pending) => !pending,
    `fixture ran "${text}"`,
  );
  const ran = Date.now();
  await until(
    async () => statSync(path).mtimeMs,
    (written) => written > ran,
    `fixture state after "${text}"`,
  );
};

/** The fixture domain's substitution keys exactly as stored ("absent" when not set). */
const watchedKeys = [
  "NSAutomaticSpellingCorrectionEnabled",
  "NSAutomaticTextReplacementEnabled",
  "NSAutomaticQuoteSubstitutionEnabled",
  "NSAutomaticDashSubstitutionEnabled",
  "NSAutomaticPeriodSubstitutionEnabled",
  "NSAutomaticCapitalizationEnabled",
  "WebAutomaticSpellingCorrectionEnabled",
  "WebAutomaticTextReplacementEnabled",
  "WebAutomaticQuoteSubstitutionEnabled",
  "WebAutomaticDashSubstitutionEnabled",
  "WebContinuousSpellCheckingEnabled",
];
function domainState(): Record<string, unknown> {
  let stored: Record<string, unknown> = {};
  try {
    const xml = execFileSync("defaults", ["export", domain, "-"]);
    stored = JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
        input: xml,
        encoding: "utf8",
      }),
    );
  } catch {}
  return Object.fromEntries(
    watchedKeys.map((key) => [key, key in stored ? stored[key] : "absent"]),
  );
}
const journals = () =>
  existsSync(journalDir)
    ? readdirSync(journalDir).filter(
        (name) => name.startsWith(`${domain}-`) && name.endsWith(".json"),
      )
    : [];
/** Removes the fixture's own preference domain (absent is fine). */
function deleteFixtureDomain() {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "ignore" });
  } catch {}
}
/** The user's settings for this fixture: everything on, one integer, one key absent. */
function writeFixturePreferences() {
  deleteFixtureDomain();
  for (const key of watchedKeys.filter(
    (key) =>
      key !== "NSAutomaticPeriodSubstitutionEnabled" &&
      key !== "NSAutomaticCapitalizationEnabled",
  ))
    execFileSync("defaults", ["write", domain, key, "-bool", "true"]);
  execFileSync("defaults", [
    "write",
    domain,
    "NSAutomaticCapitalizationEnabled",
    "-int",
    "1",
  ]);
}
const prior = () => {
  const value = domainState();
  assert.equal(value.NSAutomaticPeriodSubstitutionEnabled, "absent");
  assert.equal(value.NSAutomaticCapitalizationEnabled, 1);
  return value;
};

const client = new Client({ name: "native-actions-e2e", version: "0.1.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(root, "dist/server.js")],
  stderr: "pipe",
  env: {
    ...process.env,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  } as Record<string, string>,
});
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const reply = (result.structuredContent as Reply | undefined) ?? {
    ok: !result.isError,
    data: { content: result.content },
  };
  calls.push({
    name,
    args: {
      ...args,
      text:
        typeof args.text === "string" ? `${args.text.length} chars` : undefined,
    },
    ok: reply.ok,
    error: reply.error && {
      code: reply.error.code,
      message: reply.error.message,
    },
  });
  return reply;
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const reply = await call(name, args);
  assert.equal(reply.ok, true, JSON.stringify(reply.error ?? reply));
  return reply.data ?? {};
}
async function refused(
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const reply = await call(name, args);
  assert.equal(reply.ok, false, `expected ${code}, got success`);
  assert.equal(reply.error?.code, code, JSON.stringify(reply.error));
  return reply.error;
}

let fixture: BackgroundApp | undefined;
const extraApps: BackgroundApp[] = [];
let passed = false;
let blocked: string | undefined;
let baseline: Record<string, unknown> = {};
const userFront: FrontmostApp = frontmostApp();
const focusRecords: Record<string, unknown>[] = [];
async function focusKept(section: string) {
  await check(`user focus kept after ${section}`, async () => {
    const result = assertUserFocusKept(userFront, section);
    focusRecords.push({ section, ...result });
    return result;
  });
}
const started = Date.now();
const app = () => String(fixture?.pid ?? 0);
const observe = async (identity = app()) =>
  (await ok("macos_observe", { app: identity })) as unknown as Observation;
function find(o: Observation, label: string, role?: string) {
  const found = o.elements.find(
    (item) =>
      (item.description === label || item.title === label) &&
      (role === undefined || item.role === role),
  );
  assert.ok(found, `missing ${label}`);
  return found;
}
const center = (item: Element) => {
  assert.ok(item.bounds, `no bounds for ${item.description || item.title}`);
  return {
    x: item.bounds.x + item.bounds.width / 2,
    y: item.bounds.y + item.bounds.height / 2,
  };
};
const eventsSince = async (t: number, kinds?: string[]) =>
  (await state()).events.filter(
    (event) => event.t > t && (!kinds || kinds.includes(event.kind)),
  );
const fixtureTime = async () => {
  const events = (await state()).events;
  return events.length ? Math.max(...events.map((event) => event.t)) : 0;
};
const workerPid = async () => Number((await ok("macos_permissions")).pid);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** After `pid` was killed: waits until it is gone, then until a request starts a new worker. */
async function nextWorker(pid: number) {
  await until(
    async () => alive(pid),
    (running) => !running,
    "the killed worker exited",
    10000,
  );
  return until(
    () => workerPid().catch(() => 0),
    (next) => next > 0 && next !== pid,
    "a new worker answers",
    15000,
  );
}
function killWorker(pid: number, signal: NodeJS.Signals = "SIGKILL") {
  const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  // Only the staged test worker, never an installed or another session's worker.
  assert.ok(command.includes(workerApp), `refusing to signal ${command}`);
  process.kill(pid, signal);
}

// Text that each substitution would change: smart quotes, dash, autocorrect, Text Replacement.
const probeText = '"Hi" -- teh zqx ';
function classify(text: string | undefined) {
  const value = text ?? "";
  return {
    smartQuotes: /[“”]/.test(value),
    dash: /[—–]/.test(value),
    autocorrect: /\bthe\b/.test(value) && !/\bteh\b/.test(value),
    replacement: value.includes("zebra quartz"),
  };
}
const fieldValue = (s: FixtureState, field: string) =>
  field === "follow"
    ? s.follow
    : field === "explicit"
      ? s.explicit
      : field === "field"
        ? s.field
        : field === "web-ta"
          ? s.web.ta
          : s.web.ce;

try {
  writeFixturePreferences();
  await client.connect(transport);
  const permissions = await ok("macos_permissions");
  if (permissions.accessibility !== true) {
    blocked =
      "The isolated build worker has no Accessibility grant; UI verification blocked.";
    throw new Error(blocked);
  }
  fixture = await launchInBackground(
    fixtureApp,
    [statePath, "main"],
    async () => {
      const pid = (await state()).pid;
      return pid > 0 ? pid : undefined;
    },
  );
  await until(state, (s) => s.web?.ta !== undefined, "web view loaded", 10000);
  await Bun.sleep(500);
  await focusKept("fixture launch");
  baseline = await ok("macos_permissions");
  const userPrior = prior();
  checks.push({
    name: "fixture launched in the background with its own substitution settings",
    ok: baseline.frontmostPid !== fixture.pid && !(await state()).active,
    detail: { userPrior, flags: (await state()).followFlags },
  });

  // ---- 1. Substitution matrix: field × route × disableSubstitutions ----
  for (const field of ["follow", "explicit", "field", "web-ta", "web-ce"])
    for (const route of ["accessibility", "keys", "value"])
      for (const protect of [false, true])
        await check(
          `substitutions ${field} ${route} disableSubstitutions=${protect}`,
          async () => {
            await fixtureCommand("clear");
            await fixtureCommand(`focus ${field}`);
            // The page clears and focuses by script after the command: wait for the page.
            if (field.startsWith("web-"))
              await until(
                state,
                (s) =>
                  field === "web-ta"
                    ? s.web.focused === "ta" && s.web.ta === ""
                    : s.web.focused === "ce" && (s.web.ce ?? "") === "",
                "web field cleared and focused",
              );
            const o = await observe();
            const reply = await call("macos_type_text", {
              observationId: o.observationId,
              text: probeText,
              textRoute: route,
              disableSubstitutions: protect,
            });
            await Bun.sleep(700);
            const s = await state();
            const value = fieldValue(s, field);
            const found = classify(value);
            const changed = value !== probeText;
            const after = domainState();
            const context = s.events.find(
              (event) => event.kind === "insert_context",
            );
            const row = {
              field,
              route,
              disableSubstitutions: protect,
              ok: reply.ok,
              error: reply.error?.code,
              value,
              ...(field.startsWith("web-") ? { web: s.web } : {}),
              ...found,
              typing: reply.data?.typing ?? reply.error?.details?.typing,
              difference: reply.error?.details?.difference,
              appSawDuringInsert: context && {
                viewFlags: context.viewFlags,
                freshViewFlags: context.freshViewFlags,
                spellChecker: context.spellChecker,
              },
              suspension:
                reply.data?.substitutions ??
                reply.error?.details?.substitutions,
              restoredExactly:
                JSON.stringify(after) === JSON.stringify(userPrior),
            };
            substitutionTable.push(row);
            // The domain is back exactly as the user had it after every call.
            assert.deepEqual(after, userPrior);
            assert.equal(journals().length, 0, "journal left behind");
            if (!protect) return row;
            // With disableSubstitutions the tool never claims text it did not produce.
            if (reply.ok) assert.equal(value, probeText, JSON.stringify(row));
            else if (value === undefined || value === "")
              assert.ok(reply.error, JSON.stringify(row));
            else if (changed)
              assert.equal(reply.error?.code, "substitutions_applied");
            return row;
          },
        );
  await focusKept("substitution matrix");

  // ---- 2. Restoration after a concurrent user change, a worker kill and an owner kill ----
  await check(
    "a key the user changes during the suspension is preserved",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("focus follow");
      await fixtureCommand("stall 2500");
      const o = await observe();
      const pending = call("macos_type_text", {
        observationId: o.observationId,
        text: "abc",
        disableSubstitutions: true,
      });
      await until(
        async () => domainState(),
        (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
        "suspension visible",
      );
      execFileSync("defaults", [
        "write",
        domain,
        "NSAutomaticDashSubstitutionEnabled",
        "-int",
        "2",
      ]);
      const reply = await pending;
      const after = domainState();
      const restoration = (
        (reply.data?.substitutions ?? reply.error?.details?.substitutions) as
          | { restoration?: { keys?: Record<string, string> } }
          | undefined
      )?.restoration;
      assert.equal(after.NSAutomaticDashSubstitutionEnabled, 2);
      assert.equal(
        restoration?.keys?.NSAutomaticDashSubstitutionEnabled,
        "preserved_user_change",
      );
      assert.deepEqual(
        { ...after, NSAutomaticDashSubstitutionEnabled: true },
        userPrior,
      );
      execFileSync("defaults", [
        "write",
        domain,
        "NSAutomaticDashSubstitutionEnabled",
        "-bool",
        "true",
      ]);
      assert.deepEqual(domainState(), userPrior);
      return { restoration, reply: reply.ok ? "ok" : reply.error?.code };
    },
  );

  await check(
    "worker killed mid-type: the owner restores the settings",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("focus follow");
      await fixtureCommand("stall 4000");
      const pid = await workerPid();
      const o = await observe();
      const pending = call("macos_type_text", {
        observationId: o.observationId,
        text: "killed",
        disableSubstitutions: true,
      }).catch((error) => ({ ok: false, error: { code: String(error) } }));
      await until(
        async () => domainState(),
        (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
        "suspension visible",
      );
      const suspended = domainState();
      const journal = journals();
      const killedAt = Date.now();
      killWorker(pid);
      const restored = await until(
        async () => domainState(),
        (d) => JSON.stringify(d) === JSON.stringify(userPrior),
        "restored after the worker was killed",
        5000,
      );
      const restoredMs = Date.now() - killedAt;
      await until(
        async () => journals(),
        (j) => j.length === 0,
        "journal removed",
      );
      const reply = (await pending) as Reply;
      assert.equal(reply.ok, false, "a killed worker must not report success");
      const newPid = await nextWorker(pid);
      assert.notEqual(newPid, pid);
      return {
        suspended,
        journal,
        restored,
        restoredMs,
        reply: reply.error,
        newPid,
      };
    },
  );

  await check(
    "worker and owner killed: the next worker launch restores from the journal",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("focus follow");
      await fixtureCommand("stall 4000");
      const pid = await workerPid();
      const o = await observe();
      const pending = call("macos_type_text", {
        observationId: o.observationId,
        text: "both",
        disableSubstitutions: true,
      }).catch((error) => ({ ok: false, error: { code: String(error) } }));
      await until(
        async () => domainState(),
        (d) => d.NSAutomaticQuoteSubstitutionEnabled === false,
        "suspension visible",
      );
      const [name] = await until(
        async () => journals(),
        (j) => j.length === 1,
        "journal",
      );
      const owner = Number(
        name.slice(domain.length + 1).replace(/\.json$/, ""),
      );
      const ownerCommand = execFileSync(
        "ps",
        ["-p", String(owner), "-o", "command="],
        {
          encoding: "utf8",
        },
      );
      assert.ok(ownerCommand.includes("--substitution-guard"), ownerCommand);
      // The owner first (it cannot restore after SIGKILL), then the worker, still blocked in
      // the stalled insert, before it can react.
      process.kill(owner, "SIGKILL");
      killWorker(pid);
      await Bun.sleep(500);
      const stranded = domainState();
      assert.equal(stranded.NSAutomaticQuoteSubstitutionEnabled, false);
      assert.equal(journals().length, 1);
      await pending;
      // Any request starts a new worker, which recovers abandoned journals at launch.
      const newPid = await nextWorker(pid);
      const restored = await until(
        async () => domainState(),
        (d) => JSON.stringify(d) === JSON.stringify(userPrior),
        "restored by the next worker launch",
      );
      assert.equal(journals().length, 0);
      return { owner, stranded, restored, newPid };
    },
  );
  await focusKept("restoration");

  // ---- 3. Replace mode and the overwrite guard ----
  await check(
    "replace refuses a non-empty field and returns its text",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("focus prefilled");
      const o = await observe();
      const error = await refused(
        "macos_type_text",
        { observationId: o.observationId, text: "New", mode: "replace" },
        "would_replace_content",
      );
      assert.equal(error?.details?.previousText, "Keep this text");
      await Bun.sleep(300);
      assert.equal((await state()).prefilled, "Keep this text");
      return error?.details;
    },
  );
  await check("replace with overwrite returns the previous text", async () => {
    await fixtureCommand("focus prefilled");
    const o = await observe();
    const data = await ok("macos_type_text", {
      observationId: o.observationId,
      text: "New",
      mode: "replace",
      overwrite: true,
    });
    const replaced = data.replaced as Record<string, unknown>;
    assert.equal(replaced.previousText, "Keep this text");
    assert.equal(replaced.previousTruncated, false);
    await until(state, (s) => s.prefilled === "New", "replaced");
    return data;
  });
  await check("replace on an empty field needs no overwrite", async () => {
    await fixtureCommand("clear");
    await fixtureCommand("focus field");
    const o = await observe();
    const data = await ok("macos_type_text", {
      observationId: o.observationId,
      text: "fresh",
      mode: "replace",
    });
    assert.equal((data.replaced as Record<string, unknown>).previousText, "");
    await until(state, (s) => s.field === "fresh", "typed");
    return data;
  });
  // A tab in a one-line field is the Tab key, as on a keyboard (docs/features/native-actions.md,
  // section 8): a spreadsheet cell or a form moves on; inserted as text it stayed in one field.
  await check(
    "a tab typed into a one-line field moves on to the next field",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("tab-to prefilled");
      await fixtureCommand("focus field");
      const o = await observe();
      const data = await ok("macos_type_text", {
        observationId: o.observationId,
        text: "ab\tcd",
      });
      // Tab selects the next field's text, so "cd" replaces it.
      const s = await until(
        state,
        (value) => value.prefilled === "cd",
        "typed into the next field",
      );
      assert.equal(s.field, "ab");
      return { data, field: s.field, prefilled: s.prefilled };
    },
  );
  await check("text never follows a Tab into a secure field", async () => {
    await fixtureCommand("clear");
    await fixtureCommand("tab-to secure");
    await fixtureCommand("focus field");
    const o = await observe();
    const error = await refused(
      "macos_type_text",
      { observationId: o.observationId, text: "ab\tsecret" },
      "secure_field",
    );
    const s = await until(
      state,
      (value) => value.field === "ab",
      "the text before the Tab",
    );
    assert.equal(s.secureUnchanged, true);
    await fixtureCommand("tab-to none");
    return { error, field: s.field };
  });
  // Focus that settles on a control that is no text (a checkbox's AXValue is settable too) stops
  // the typing: a space would toggle it (review of eabeb57).
  await check("text never follows a Tab into a checkbox", async () => {
    await fixtureCommand("clear");
    await fixtureCommand("tab-to checkbox");
    await fixtureCommand("focus field");
    const o = await observe();
    const error = await refused(
      "macos_type_text",
      { observationId: o.observationId, text: "ab\t x" },
      "focus_unconfirmed",
    );
    await Bun.sleep(300);
    const s = await state();
    assert.equal(s.checkbox, false, JSON.stringify(s));
    await fixtureCommand("tab-to none");
    return { error, field: s.field };
  });
  // The rest of the text waits for focus to settle on another editable field of the same window
  // (review of 90cee1b): a Tab that moves nothing stops the typing there.
  // The Tab-row bench (review of 90cee1b and eabeb57): each run waits for its text to land and
  // each Tab for focus to move; a 20-cell row stays well inside the speed gate.
  await check(
    "a 20-cell row typed with Tabs fills every cell quickly",
    async () => {
      await fixtureCommand("row");
      await until(
        () => state(),
        (value) => (value.row ?? []).length === 20,
        "row",
      );
      try {
        const o = await observe();
        const first = find(o, "Row cell 1", "AXTextField");
        const text = Array.from(
          { length: 20 },
          (_, index) => `c${index + 1}`,
        ).join("\t");
        const started = Date.now();
        await ok("macos_type_text", {
          observationId: o.observationId,
          elementId: first.elementId,
          text,
        });
        const ms = Date.now() - started;
        const s = await until(
          () => state(),
          (value) => (value.row ?? [])[19] === "c20",
          "every cell",
        );
        assert.deepEqual(
          s.row,
          Array.from({ length: 20 }, (_, index) => `c${index + 1}`),
        );
        assert.ok(ms < 6000, `row took ${ms} ms`);
        return { ms, perCellMs: Math.round(ms / 20) };
      } finally {
        await fixtureCommand("closerow");
      }
    },
  );
  await check("text stops after a Tab that does not move focus", async () => {
    await fixtureCommand("clear");
    await fixtureCommand("tab-to none");
    await fixtureCommand("focus field");
    const o = await observe();
    const error = await refused(
      "macos_type_text",
      { observationId: o.observationId, text: "ab\tcd" },
      "focus_not_moved",
    );
    await Bun.sleep(300);
    const s = await state();
    assert.ok(
      !s.field.includes("cd") && !s.prefilled.includes("cd"),
      JSON.stringify(s.field),
    );
    return { error, field: s.field };
  });
  await check(
    "a line break before the end of the text into a one-line field is refused before typing",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("focus field");
      const o = await observe();
      const error = await refused(
        "macos_type_text",
        { observationId: o.observationId, text: "ab\ncd" },
        "invalid_input",
      );
      await Bun.sleep(300);
      assert.equal((await state()).field, "");
      return error;
    },
  );
  await check(
    "replace returns at most 500 characters of long content",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("fill follow 600");
      await fixtureCommand("focus follow");
      const o = await observe();
      const data = await ok("macos_type_text", {
        observationId: o.observationId,
        text: "short",
        mode: "replace",
        overwrite: true,
      });
      const replaced = data.replaced as Record<string, unknown>;
      assert.equal(String(replaced.previousText).length, 500);
      assert.equal(replaced.previousLength, 600);
      assert.equal(replaced.previousTruncated, true);
      await until(state, (s) => s.follow === "short", "replaced");
      return {
        previousLength: replaced.previousLength,
        truncated: replaced.previousTruncated,
      };
    },
  );
  await check("replace in a WebKit textarea", async () => {
    await fixtureCommand("clear");
    await fixtureCommand("fill web-ta 12");
    await fixtureCommand("focus web-ta");
    // Page script runs after the command: wait for the page itself.
    await until(
      state,
      (s) => s.web?.ta?.length === 12 && s.web?.focused === "ta",
      "web textarea filled and focused",
    );
    const o = await observe();
    const reply = await call("macos_type_text", {
      observationId: o.observationId,
      text: "web new",
      mode: "replace",
      overwrite: true,
    });
    await Bun.sleep(500);
    const s = await state();
    return { reply: reply.ok ? reply.data : reply.error, value: s.web.ta };
  });
  await check("replace never touches a secure field", async () => {
    await fixtureCommand("focus secure");
    const o = await observe();
    const error = await refused(
      "macos_type_text",
      {
        observationId: o.observationId,
        text: "x",
        mode: "replace",
        overwrite: true,
      },
      "secure_field",
    );
    assert.equal(JSON.stringify(error).includes("hunter2"), false);
    assert.equal((await state()).secureUnchanged, true);
    return error;
  });
  await focusKept("replace");

  // ---- 4. target: "focused" ----
  await check("press_key target focused reaches a canvas", async () => {
    await fixtureCommand("clear");
    await fixtureCommand("focus canvas");
    const o = await observe();
    const data = await ok("macos_press_key", {
      observationId: o.observationId,
      key: "k",
      target: "focused",
    });
    assert.equal(
      (data.focusedTarget as Record<string, unknown>).role,
      "AXLayoutArea",
    );
    await until(state, (s) => s.canvasKeys === "k", "canvas key");
    return data.focusedTarget;
  });
  await check("type_text target focused types keys into a canvas", async () => {
    await fixtureCommand("focus canvas");
    const o = await observe();
    const data = await ok("macos_type_text", {
      observationId: o.observationId,
      text: "hi",
      target: "focused",
    });
    await until(state, (s) => s.canvasKeys === "khi", "canvas typing");
    return data;
  });
  await check("click target focused presses the focused canvas", async () => {
    const t = await fixtureTime();
    await fixtureCommand("focus canvas");
    const o = await observe();
    const data = await ok("macos_click", {
      observationId: o.observationId,
      target: "focused",
    });
    const presses = await until(
      () => eventsSince(t, ["canvas_press", "canvas_click"]),
      (e) => e.length > 0,
      "canvas press",
    );
    return { focusedTarget: data.focusedTarget, presses };
  });
  // AXPress refused or unsupported means the press did not happen: the click goes to the element's
  // centre with the pointer instead of failing (smoke-2 878dd2c5, Disk Utility -25205).
  await check(
    "a click on an element that refuses AXPress lands with the pointer",
    async () => {
      const t = await fixtureTime();
      const o = await observe();
      const button = find(o, "Refusing press", "AXButton");
      const data = await ok("macos_click", {
        observationId: o.observationId,
        elementId: button.elementId,
      });
      assert.equal(
        (data.pressFallback as { axError?: number } | undefined)?.axError,
        -25200,
        JSON.stringify(data).slice(0, 400),
      );
      const clicks = await until(
        () => eventsSince(t, ["refusing_click"]),
        (events) => events.length > 0,
        "pointer click on the refusing button",
      );
      return { fallback: data.pressFallback, clicks: clicks.length };
    },
  );
  // The fallback clicks only the element itself (review of 354cadd): not another element lying
  // over its centre, and not a disabled one; both keep the refusal.
  for (const [label, what] of [
    ["Covered refusing press", "another element covers"],
    ["Disabled refusing press", "is disabled"],
  ] as const) {
    await check(
      `a refused press on an element that ${what} keeps the refusal and clicks nothing`,
      async () => {
        const t = await fixtureTime();
        const o = await observe();
        const button = find(o, label, "AXButton");
        const error = await refused(
          "macos_click",
          { observationId: o.observationId, elementId: button.elementId },
          "accessibility_error",
        );
        await Bun.sleep(300);
        const events = await eventsSince(t, ["cover_click", "refusing_click"]);
        assert.equal(events.length, 0, JSON.stringify(events));
        return error;
      },
    );
  }
  await check(
    "target focused without a focused element is refused",
    async () => {
      await fixtureCommand("focus none");
      const o = await observe();
      return await refused(
        "macos_press_key",
        { observationId: o.observationId, key: "k", target: "focused" },
        "no_focused_element",
      );
    },
  );
  await check("type_text target focused refuses a secure field", async () => {
    await fixtureCommand("focus secure");
    const o = await observe();
    return await refused(
      "macos_type_text",
      { observationId: o.observationId, text: "x", target: "focused" },
      "secure_field",
    );
  });

  // ---- 5. Drag paths ----
  await check("drag follows a multi-point path", async () => {
    const o = await observe();
    const pad = find(o, "Drag pad");
    assert.ok(pad.bounds);
    const { x, y, width, height } = pad.bounds;
    const points = [
      { x: x + 20, y: y + 20 },
      { x: x + width - 20, y: y + 20 },
      { x: x + width - 20, y: y + height - 20 },
      { x: x + 20, y: y + height - 20 },
      { x: x + width / 2, y: y + height / 2 },
    ];
    const t = await fixtureTime();
    const data = await ok("macos_drag", {
      observationId: o.observationId,
      points,
    });
    const events = await until(
      () =>
        eventsSince(t, ["drag_down", "drag_move", "drag_up", "window_event"]),
      (e) => e.some((event) => event.kind === "drag_up"),
      "drag up",
    );
    const at = (event: FixtureEvent) => ({
      x: Number(event.x),
      y: Number(event.y),
    });
    const near = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      Math.hypot(a.x - b.x, a.y - b.y) < 2;
    const down = events.find((event) => event.kind === "drag_down");
    const up = events.find((event) => event.kind === "drag_up");
    assert.ok(down && up);
    assert.ok(near(at(down), points[0]), JSON.stringify(down));
    assert.ok(near(at(up), points[4]), JSON.stringify(up));
    // The path turns at each corner. The worker posts ten samples per segment and AppKit may
    // coalesce one of them, the corner itself included (a foreground VM run missed {340, 430}),
    // so a sample within one step of the corner counts; a path that cut the corner passes far
    // more than a step away.
    const distance = (
      a: { x: number; y: number },
      b: { x: number; y: number },
    ) => Math.hypot(a.x - b.x, a.y - b.y);
    for (const [index, point] of points.slice(1, 4).entries()) {
      const step =
        Math.max(
          distance(points[index], point),
          distance(point, points[index + 2]),
        ) / 10;
      assert.ok(
        events.some(
          (event) =>
            event.kind === "drag_move" &&
            distance(at(event), point) <= step + 1,
        ),
        `path missed ${JSON.stringify(point)}`,
      );
    }
    assert.equal(
      events.some((event) => event.active),
      false,
    );
    return { drag: data.drag, events: events.length };
  });
  await check("drag path validation", async () => {
    const o = await observe();
    const one = await call("macos_drag", {
      observationId: o.observationId,
      points: [{ x: 1, y: 1 }],
    });
    assert.equal(one.ok, false);
    const many = await call("macos_drag", {
      observationId: o.observationId,
      points: Array.from({ length: 21 }, (_, i) => ({ x: i, y: i })),
    });
    assert.equal(many.ok, false);
    const pad = find(o, "Drag pad");
    const outside = await refused(
      "macos_drag",
      {
        observationId: o.observationId,
        points: [center(pad), { x: -5000, y: -5000 }],
      },
      "outside_app_window",
    );
    assert.equal(outside?.details?.index, 1);
    return {
      one: one.error?.code ?? "schema",
      many: many.error?.code ?? "schema",
      outside,
    };
  });
  await focusKept("drag");

  // Screenshot pixels passed as screen points landed on another app (smoke-1 on 6f91869,
  // Anaconda a08d4ef6): the refusal names the screen point those pixels are.
  await check(
    "a point refused outside the app names the screen point its screenshot pixels are",
    async () => {
      const shot = await call("macos_screenshot", {
        app: app(),
        image: { maxLongEdge: 400 },
      });
      assert.equal(shot.ok, true, JSON.stringify(shot.error));
      const o = await observe();
      // (5, 5) is in the menu bar as a screen point, inside the window as a pixel.
      const error = await refused(
        "macos_click",
        { observationId: o.observationId, x: 5, y: 5 },
        "outside_app_window",
      );
      assert.match(
        String(error?.message),
        /pixels of the last screenshot of this app \(\d+x\d+\), they are the screen point \(\d+, \d+\)/,
      );
      return error?.message;
    },
  );

  // ---- 6. Hover ----
  // Measurement with an explicit pointer route (the default refuses AppKit hover, below). Two
  // passes: one run after the drag delivered no events to its first two targets.
  for (const pass of [1, 2])
    for (const label of [
      "Hover always",
      "Hover active app",
      "Hover key window",
      "Tool tip button",
    ])
      await check(`hover ${label} (pass ${pass})`, async () => {
        await Bun.sleep(300);
        const o = await observe();
        const target = find(o, label);
        const t = await fixtureTime();
        const data = await ok("macos_move", {
          observationId: o.observationId,
          elementId: target.elementId,
          durationMs: label === "Tool tip button" ? 2500 : 300,
          pointerRoute: "pid",
        });
        await Bun.sleep(300);
        const events = await eventsSince(t, [
          "hover_enter",
          "hover_move",
          "hover_exit",
        ]);
        const delivered = (await eventsSince(t, ["window_event"])).map(
          (event) => event.type,
        );
        const mine = events.filter((event) => event.view === label);
        const hover = data.hover as Record<string, unknown>;
        const row = {
          pass,
          target: label,
          entered: mine.some((event) => event.kind === "hover_enter"),
          moved: mine.some((event) => event.kind === "hover_move"),
          appeared: hover.appeared,
          help: hover.help,
          windowEvents: delivered,
          activeDuringHover: mine.some((event) => event.active),
        };
        hoverTable.push(row);
        return row;
      });
  await check("hover web content", async () => {
    const o = await observe();
    const target = o.elements.find(
      (item) =>
        item.title === "Web hover" ||
        item.value === "Web hover" ||
        item.description === "Web hover",
    );
    assert.ok(target, "web hover element");
    const t = await fixtureTime();
    await ok("macos_move", {
      observationId: o.observationId,
      elementId: target.elementId,
      durationMs: 500,
      pointerRoute: "pid",
    });
    await Bun.sleep(300);
    const delivered = (await eventsSince(t, ["window_event"])).map(
      (event) => event.type,
    );
    const events = await eventsSince(t, [
      "web_mouseover",
      "web_mouseenter",
      "web_mousemove",
    ]);
    const s = await state();
    const row = {
      target: "Web hover",
      events: events.map((event) => event.kind),
      hovered: s.web.hovered,
      windowEvents: delivered,
    };
    hoverTable.push(row);
    return row;
  });
  await check(
    "background hover in an AppKit app is refused with the tool tip text",
    async () => {
      const o = await observe();
      const target = find(o, "Tool tip button");
      const t = await fixtureTime();
      const error = await refused(
        "macos_move",
        { observationId: o.observationId, elementId: target.elementId },
        "hover_requires_foreground",
      );
      assert.equal(error?.details?.help, "Fixture tool tip text");
      await Bun.sleep(400);
      assert.equal(
        (await eventsSince(t, ["window_event"])).length,
        0,
        "nothing sent",
      );
      return error;
    },
  );
  await check("hover outside the windows is refused", async () => {
    const o = await observe();
    return await refused(
      "macos_move",
      { observationId: o.observationId, x: -5000, y: -5000 },
      "outside_app_window",
    );
  });
  unverified.push(`hover through a foreground lease: ${foregroundSkipReason}`);
  await focusKept("hover");

  // ---- 7. Context menus ----
  // The user's own input reaching the target while the menu is open makes the call refuse
  // (section 9 of the doc). That is the user's, not a test failure: record it, wait out the quiet
  // period and run the case once more.
  const interruptions = [
    "user_interaction_active",
    "user_intervention_requires_observation",
  ];
  class UserInterrupted extends Error {}
  const notInterrupted = (reply: Reply, label: string) => {
    const report = reply.error?.details?.contextMenu as
      | { inputSource?: string }
      | undefined;
    // Hardware input during the call, or a refusal before the menu opened because such input
    // is still inside its quiet period (no menu report then).
    if (
      interruptions.includes(String(reply.error?.code)) &&
      (report === undefined || report.inputSource === "hardware_or_system")
    ) {
      hardwareInterruptions.push({ label, report });
      throw new UserInterrupted(JSON.stringify(report));
    }
    return reply;
  };
  const onceMoreIfUser =
    <T>(body: () => Promise<T>) =>
    async () => {
      try {
        return await body();
      } catch (error) {
        if (!(error instanceof UserInterrupted)) throw error;
        await Bun.sleep(1500);
        return { interruptedByUserInput: error.message, retry: await body() };
      }
    };
  await check(
    "context menu lists items and closes",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const t = await fixtureTime();
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          elementId: target.elementId,
        }),
        "context menu lists items and closes",
      );
      const events = await eventsSince(t, [
        "menu_open",
        "menu_close",
        "menu_choose",
        "menu_right_down",
      ]);
      const row = {
        case: "list",
        actions: target.actions,
        reply: reply.ok ? reply.data?.contextMenu : reply.error,
        events,
      };
      contextMenuTable.push(row);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      const menu = reply.data?.contextMenu as Record<string, unknown>;
      assert.equal(menu.closed, true);
      assert.equal(menu.frontmostChanged, false);
      assert.equal(menu.pointerMoved, false);
      assert.deepEqual(
        (menu.items as { title: string; separator?: boolean }[])
          .filter((item) => !item.separator)
          .map((item) => item.title),
        ["Alpha", "Beta", "More", "Disabled"],
      );
      assert.equal(
        events.some((event) => event.kind === "menu_choose"),
        false,
      );
      return row;
    }),
  );
  await check(
    "context menu chooses a submenu item",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const t = await fixtureTime();
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          elementId: target.elementId,
          path: ["More", "Gamma"],
        }),
        "context menu chooses a submenu item",
      );
      const events = await until(
        () => eventsSince(t, ["menu_open", "menu_close", "menu_choose"]),
        (e) => e.some((event) => event.kind === "menu_close"),
        "menu closed",
      );
      const row = {
        case: "choose",
        reply: reply.ok ? reply.data?.contextMenu : reply.error,
        events,
      };
      contextMenuTable.push(row);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      assert.ok(
        events.some(
          (event) => event.kind === "menu_choose" && event.item === "Gamma",
        ),
      );
      assert.equal(
        events.some((event) => event.active),
        false,
      );
      return row;
    }),
  );
  await check(
    "context menu refuses a disabled item and closes",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          elementId: target.elementId,
          path: ["Disabled"],
        }),
        "context menu refuses a disabled item and closes",
      );
      assert.equal(
        reply.error?.code,
        "menu_item_disabled",
        JSON.stringify(reply),
      );
      await Bun.sleep(300);
      const o2 = await observe();
      assert.equal(
        o2.elements.some((item) => item.role === "AXMenu"),
        false,
      );
      return "closed";
    }),
  );
  await check(
    "context menu by right-click",
    onceMoreIfUser(async () => {
      const o = await observe();
      const target = find(o, "Context target");
      const t = await fixtureTime();
      const reply = notInterrupted(
        await call("macos_context_menu", {
          observationId: o.observationId,
          ...center(target),
          method: "right_click",
          path: ["Beta"],
        }),
        "context menu by right-click",
      );
      await Bun.sleep(400);
      const events = await eventsSince(t);
      const row = {
        case: "right_click",
        reply: reply.ok ? reply.data?.contextMenu : reply.error,
        events: events.map((event) => [event.kind, event.item, event.active]),
      };
      contextMenuTable.push(row);
      return row;
    }),
  );
  await focusKept("context menus");

  // ---- 8. The default typing path never types twice (follow-up; section 8 of the doc) ----
  // The fixture stalls its main thread inside the next insertion, so the Accessibility insert is
  // answered late or not at all. No typing option is passed: this is the shared default route.
  const typedOnce = async (
    text: string,
    stallMs: number,
    afterContextMenu: boolean,
  ) => {
    await fixtureCommand("clear");
    await fixtureCommand("focus follow");
    if (afterContextMenu) {
      const o = await observe();
      await ok("macos_context_menu", {
        observationId: o.observationId,
        elementId: find(o, "Context target").elementId,
      });
    }
    await fixtureCommand(`stall ${stallMs}`);
    const o = await observe();
    const sent = Date.now();
    const reply = await call("macos_type_text", {
      observationId: o.observationId,
      text,
    });
    const replyMs = Date.now() - sent;
    // Refused before the insert reached the fixture (the user's own input in its quiet period):
    // nothing was typed, so the case may run once more.
    if (
      interruptions.includes(String(reply.error?.code)) &&
      !(await state()).events.some((event) => event.kind === "stall")
    ) {
      hardwareInterruptions.push({
        label: `typing ${text}`,
        error: reply.error?.code,
      });
      throw new UserInterrupted(String(reply.error?.message));
    }
    // Let the stall end and anything still queued (a late insert, fallback keys) arrive.
    await Bun.sleep(Math.max(0, stallMs - replyMs) + 1500);
    const settled = await state();
    const row = {
      stallMs,
      afterContextMenu,
      replyMs,
      reply: reply.ok ? "ok" : reply.error?.code,
      field: settled.follow,
      stalls: settled.events.filter((event) => event.kind === "stall"),
    };
    typingRows.push(row);
    assert.equal(settled.follow, text, `typed once: ${JSON.stringify(row)}`);
    assert.ok(
      reply.ok || reply.error?.code === "insert_uncertain",
      JSON.stringify(row),
    );
    return row;
  };
  await check(
    "default type_text after a context menu types a stalled insert once",
    onceMoreIfUser(() => typedOnce("short", 2500, true)),
  );
  await check(
    "default type_text types an insert stalled past two AX timeouts once",
    onceMoreIfUser(() => typedOnce("late", 13000, false)),
  );
  await focusKept("default typing");

  // ---- 9. The user's own input while our context menu is open (section 9 of the doc) ----
  // The fixture holds its next menu for 1 s, before it shows or while it tracks, and another
  // process sends input to the fixture 300 ms into the call.
  const menuWithUserInput = async (
    stall: "before" | "during",
    input: string[],
    path?: string[],
  ) => {
    await fixtureCommand("clear");
    // An earlier case's interruption needs its quiet period before the next explicit read.
    await Bun.sleep(900);
    const o = await observe();
    const target = find(o, "Context target");
    const pad = center(find(o, "Drag pad"));
    const args =
      input[0] === "click" ? ["click", String(pad.x), String(pad.y)] : input;
    await fixtureCommand(`menu-stall ${stall} 1000`);
    const t = await fixtureTime();
    const pending = call("macos_context_menu", {
      observationId: o.observationId,
      elementId: target.elementId,
      ...(path ? { path } : {}),
    });
    await Bun.sleep(300);
    execFileSync(injector, [String(fixture?.pid), ...args]);
    const reply = await pending;
    await Bun.sleep(1500);
    const events = await eventsSince(t, [
      "menu_open",
      "menu_close",
      "menu_choose",
      "menu_stall",
      "drag_down",
    ]);
    await Bun.sleep(800);
    const after = await observe();
    const row = {
      stall,
      input: input.join(" "),
      path: path ?? null,
      reply: reply.ok
        ? { ok: true, contextMenu: reply.data?.contextMenu }
        : reply.error,
      fixtureEvents: events.map((event) => [
        event.kind,
        event.item ?? event.phase ?? null,
      ]),
      menuOpenAfter: after.elements.some((item) => item.role === "AXMenu"),
    };
    menuInputTable.push(row);
    assert.equal(reply.ok, false, `never a success: ${JSON.stringify(row)}`);
    assert.ok(
      interruptions.includes(String(reply.error?.code)),
      JSON.stringify(row),
    );
    const report = reply.error?.details?.contextMenu as
      | { closed?: boolean; chosen?: unknown }
      | undefined;
    assert.equal(report?.closed, true, JSON.stringify(row));
    // The monitor sees input sent to a busy app only when the app takes it, so a choice sent in
    // that window can precede it: then the refusal names it. Never a choice the result hides.
    const ours = events.some(
      (event) => event.kind === "menu_choose" && event.item === path?.at(-1),
    );
    assert.deepEqual(
      report?.chosen ?? null,
      ours ? path : null,
      JSON.stringify(row),
    );
    assert.equal(
      events.filter((event) => event.kind === "menu_open").length,
      events.filter((event) => event.kind === "menu_close").length,
      `menu left open: ${JSON.stringify(row)}`,
    );
    assert.equal(row.menuOpenAfter, false, JSON.stringify(row));
    return row;
  };
  for (const [stall, input, path] of [
    ["before", ["control"], ["Beta"]],
    ["before", ["escape"], ["Beta"]],
    ["before", ["down-return"], ["Beta"]],
    ["before", ["click"], ["Beta"]],
    ["during", ["control"], ["Beta"]],
    ["during", ["down-return"], ["Beta"]],
    ["during", ["control"], undefined],
  ] as const)
    await check(
      `context menu with the user's ${input.join(" ")} ${stall === "before" ? "before it shows" : "while it is open"}${path ? "" : " (list only)"}`,
      () => menuWithUserInput(stall, [...input], path && [...path]),
    );
  await focusKept("context menus and user input");

  // ---- 7b. Pointer input by app toolkit (docs/features/native-actions.md, section 11) ----
  // Stand-ins: this fixture's binary in bundles that carry the library the worker detects.
  const standIn = async (name: string, marker: string) => {
    const bundle = resolve(root, `build/${name}.app`);
    await rm(bundle, { recursive: true, force: true });
    await mkdir(`${bundle}/Contents/MacOS`, { recursive: true });
    await mkdir(dirname(`${bundle}/Contents/${marker}`), { recursive: true });
    await writeFile(
      `${bundle}/Contents/Info.plist`,
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${domain}.${name.toLowerCase().replace(/[^a-z]+/g, "-")}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>native-actions-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    await copyFile(
      `${fixtureApp}/Contents/MacOS/native-actions-fixture`,
      `${bundle}/Contents/MacOS/native-actions-fixture`,
    );
    // An empty, signed library under the name the worker looks for.
    execFileSync(
      "xcrun",
      [
        "clang",
        "-dynamiclib",
        "-x",
        "c",
        "/dev/null",
        "-o",
        `${bundle}/Contents/${marker}`,
      ],
      { stdio: "pipe" },
    );
    signForTests(`${bundle}/Contents/${marker}`);
    signForTests(bundle);
    const path = resolve(dir, `${name.replace(/\W+/g, "-")}-state.json`);
    statePaths.set(name, path);
    const read = async () =>
      JSON.parse(await readFile(path, "utf8")) as FixtureState;
    const instance = await launchInBackground(
      bundle,
      [path, "main"],
      async () => {
        const pid = (await read().catch(() => ({ pid: 0 }))).pid;
        return pid > 0 ? pid : undefined;
      },
    );
    extraApps.push(instance);
    await until(
      read,
      (value) => Number(value.mainWindowNumber) > 0,
      `${name} window`,
      10000,
    );
    return { id: String(instance.pid), read };
  };
  /** A window screenshot of the app, as the model takes one, and the pixel of a screen point. */
  const shot = async (identity: string, windowId: number) => {
    const reply = await call("macos_screenshot", { app: identity, windowId });
    const text = (
      (reply.data?.content as { type: string; text?: string }[] | undefined) ??
      []
    ).find((item) => item.type === "text")?.text;
    const meta = (
      reply.data?.captureId ? reply.data : JSON.parse(text ?? "{}")
    ) as {
      captureId: string;
      pixelWidth: number;
      pixelHeight: number;
      bounds: { x: number; y: number; width: number; height: number };
    };
    const pixel = (point: { x: number; y: number }) => ({
      x: ((point.x - meta.bounds.x) * meta.pixelWidth) / meta.bounds.width,
      y: ((point.y - meta.bounds.y) * meta.pixelHeight) / meta.bounds.height,
    });
    return { ...meta, pixel };
  };
  const vcl = await standIn(
    "VCL Stand-in",
    "Frameworks/libvclplug_osxlo.dylib",
  );
  await check(
    "a background click in an app that reads the real pointer is refused before sending",
    async () => {
      const o = await observe(vcl.id);
      const error = await refused(
        "macos_click",
        { observationId: o.observationId, ...center(find(o, "Pointer probe")) },
        "pointer_requires_foreground",
      );
      assert.equal(
        (await vcl.read()).events.filter((event) => event.kind === "probe_down")
          .length,
        0,
      );
      return error;
    },
  );
  await check(
    "a background scroll in an app that reads the real pointer is refused before sending",
    async () => {
      const o = await observe(vcl.id);
      return refused(
        "macos_scroll",
        {
          observationId: o.observationId,
          ...center(find(o, "Pointer probe")),
          direction: "down",
        },
        "pointer_requires_foreground",
      );
    },
  );
  await check(
    "a click on its text field focuses the field through Accessibility",
    async () => {
      await fixtureCommand("focus none", "VCL Stand-in");
      const o = await observe(vcl.id);
      const data = await ok("macos_click", {
        observationId: o.observationId,
        elementId: find(o, "AppKit text field").elementId,
      });
      assert.equal(
        (data.selection as { route?: string } | undefined)?.route,
        "accessibility_focus",
        JSON.stringify(data),
      );
      await until(
        vcl.read,
        (value) => value.focus === "field",
        "field focused",
      );
      return data;
    },
  );
  if (foregroundTests)
    await check(
      "a foreground click there moves the real pointer to the point and puts it back",
      async () => {
        const before = (await ok("macos_permissions")).hardwarePointer as {
          x: number;
          y: number;
        };
        const o = await observe(vcl.id);
        const point = center(find(o, "Pointer probe"));
        const data = await ok("macos_click", {
          observationId: o.observationId,
          ...point,
          delivery: "foreground",
        });
        const pressed = await until(
          vcl.read,
          (value) => value.events.some((event) => event.kind === "probe_down"),
          "probe pressed",
        );
        const press = pressed.events.find(
          (event) => event.kind === "probe_down",
        ) as FixtureEvent & {
          pointer: { x: number; y: number };
        };
        // The stand-in reads the real pointer at the press, as LibreOffice does.
        assert.ok(
          Math.abs(press.pointer.x - point.x) <= 2 &&
            Math.abs(press.pointer.y - point.y) <= 2,
          JSON.stringify({ press, point }),
        );
        assert.equal(
          (data.pointer as { movedPointer?: boolean }).movedPointer,
          true,
        );
        const after = await until(
          async () =>
            (await ok("macos_permissions")).hardwarePointer as {
              x: number;
              y: number;
            },
          (value) => Math.hypot(value.x - before.x, value.y - before.y) <= 1.5,
          "pointer back",
        );
        return { press: press.pointer, point, before, after };
      },
    );
  else
    unverified.push(
      `a foreground click in an app that reads the real pointer: ${foregroundSkipReason}`,
    );

  // A click at a point of a window screenshot goes to that window, also when another window of
  // the app covers the point (docs/features/native-actions.md, section 11).
  await check(
    "a screenshot click reaches the screenshot's window under another window of the app",
    async () => {
      await fixtureCommand("cover on");
      const covered = await until(
        state,
        (value) => Number(value.coverWindowNumber) > 0,
        "cover window",
      );
      const o = await observe();
      const target = center(find(o, "Canvas"));
      const image = await shot(app(), Number(covered.mainWindowNumber));
      const t = await fixtureTime();
      const data = await ok("macos_click", {
        observationId: image.captureId,
        ...image.pixel(target),
      });
      const events = await until(
        () => eventsSince(t, ["canvas_click", "cover_click"]),
        (value) => value.length > 0,
        "press",
      );
      await fixtureCommand("cover off");
      assert.deepEqual(
        events.map((event) => event.kind),
        ["canvas_click"],
        JSON.stringify(events),
      );
      return { data, events };
    },
  );
  // GTK 3 (GIMP 3) and GTK 2 (GIMP 2.10's libgtk-quartz) bundles (review of 90cee1b).
  for (const [name, library] of [
    ["GTK Stand-in", "Resources/lib/libgtk-3.0.dylib"],
    ["GTK Two Stand-in", "Resources/lib/libgtk-quartz-2.0.0.dylib"],
  ] as const) {
    const gtk = await standIn(name, library);
    await check(
      `a GTK app's covered window is refused, never clicked through the window above (${name})`,
      async () => {
        await fixtureCommand("cover on", name);
        const covered = await until(
          gtk.read,
          (value) => Number(value.coverWindowNumber) > 0,
          "cover window",
        );
        const o = await observe(gtk.id);
        const target = center(find(o, "Canvas"));
        const image = await shot(gtk.id, Number(covered.mainWindowNumber));
        const error = await refused(
          "macos_click",
          { observationId: image.captureId, ...image.pixel(target) },
          "window_covered",
        );
        assert.equal(
          (await gtk.read()).events.filter((event) =>
            ["canvas_click", "cover_click"].includes(event.kind),
          ).length,
          0,
        );
        await fixtureCommand("cover off", name);
        return error;
      },
    );
  }
  await focusKept("toolkit stand-ins");

  // ---- 8. Quit ----
  const quitInstance = async (which: "quit-clean" | "quit-dirty") => {
    const path = resolve(dir, `${which}-state.json`);
    statePaths.set(which, path);
    // A second instance must not read the pid an earlier one left in the same state file.
    await rm(path, { force: true });
    const instance = await launchInBackground(
      fixtureApp,
      [path, which],
      async () => {
        const pid = (JSON.parse(await readFile(path, "utf8")) as FixtureState)
          .pid;
        return pid > 0 ? pid : undefined;
      },
    );
    extraApps.push(instance);
    await Bun.sleep(600);
    return instance;
  };
  await check("quit a clean app", async () => {
    const instance = await quitInstance("quit-clean");
    const data = await ok("macos_quit_app", { app: String(instance.pid) });
    assert.equal(data.status, "terminated");
    assert.equal(data.forced, false);
    assert.equal(data.method, "menu");
    await instance.exited;
    return data;
  });
  // An action's own screenshot (docs/features/tool-loop.md, section 15).
  await check(
    "an action with includeScreenshot returns the window image and a usable next observation",
    async () => {
      const o = await observe();
      const canvas = find(o, "Canvas").elementId;
      const raw = await client.callTool({
        name: "macos_click",
        arguments: {
          observationId: o.observationId,
          elementId: canvas,
          includeScreenshot: true,
        },
      });
      const reply = raw.structuredContent as Reply;
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      const shot = reply.data?.screenshot as {
        contentIndex?: number;
        pixelWidth?: number;
        mimeType?: string;
      };
      const image = (raw.content as { type: string; data?: string }[])[
        shot?.contentIndex ?? -1
      ];
      assert.equal(image?.type, "image", JSON.stringify(shot));
      assert.ok((image?.data?.length ?? 0) > 1000);
      assert.ok(Number(shot.pixelWidth) > 0);
      // Its elements come with its ID (review of 4496d9b): the canvas click opened nothing new,
      // so these are the paired read's, not the action's new ones.
      const listed = (reply.data?.elements as string[] | undefined) ?? [];
      assert.ok(listed.length > 0, JSON.stringify(reply.data));
      // The paired read is the next observation: it authorizes the next action.
      const next = await ok("macos_click", {
        observationId: reply.data?.observationId,
        elementId: canvas,
      });
      return { screenshot: shot, next: next.status };
    },
  );
  // A sheet the action opened comes last in tree order, after the window's 45 rows: its controls
  // are listed first, and a cut list says so (tool-loop.md, section 15).
  await check(
    "an action that opens a sheet lists the sheet's controls with its screenshot",
    async () => {
      await fixtureCommand("form");
      await until(
        () => state(),
        (value) => value.formWindow === true,
        "form",
      );
      try {
        const o = await observe();
        const open = find(o, "Open Details", "AXButton");
        const raw = await client.callTool({
          name: "macos_click",
          arguments: {
            observationId: o.observationId,
            elementId: open.elementId,
            includeScreenshot: true,
          },
        });
        const reply = raw.structuredContent as Reply;
        assert.equal(reply.ok, true, JSON.stringify(reply.error));
        const listed = (reply.data?.elements as string[] | undefined) ?? [];
        assert.ok(
          listed.some((line) => line.includes("Details OK")),
          listed.join("\n"),
        );
        assert.ok(
          Number(reply.data?.elementsTotal) > listed.length,
          JSON.stringify(reply.data),
        );
        assert.match(String(reply.data?.message), /observe for the rest/);
        return {
          shown: reply.data?.elementsShown,
          total: reply.data?.elementsTotal,
        };
      } finally {
        await fixtureCommand("closeform");
      }
    },
  );
  // The action screenshot's captureId works as a macos_screenshot captureId: x/y are that image's
  // pixels (smoke-2 3c1ab04a: the model got stale_observation with it).
  await check(
    "an action screenshot's captureId authorizes a click in that image's pixels",
    async () => {
      const o = await observe();
      const canvas = find(o, "Canvas");
      const raw = await client.callTool({
        name: "macos_click",
        arguments: {
          observationId: o.observationId,
          elementId: canvas.elementId,
          includeScreenshot: true,
        },
      });
      const reply = raw.structuredContent as Reply;
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      const image = reply.data?.screenshot as {
        captureId: string;
        pixelWidth: number;
        pixelHeight: number;
        bounds: { x: number; y: number; width: number; height: number };
      };
      const target = center(canvas);
      const t = await fixtureTime();
      await ok("macos_click", {
        observationId: image.captureId,
        x:
          ((target.x - image.bounds.x) * image.pixelWidth) / image.bounds.width,
        y:
          ((target.y - image.bounds.y) * image.pixelHeight) /
          image.bounds.height,
      });
      const clicks = await until(
        () => eventsSince(t, ["canvas_click"]),
        (events) => events.length > 0,
        "canvas click through the captureId",
      );
      return { captureId: image.captureId, clicks: clicks.length };
    },
  );
  // One paired read hands out two tokens (its observationId and its captureId); an action with
  // either uses up both (review of 354cadd, finding 4).
  await check(
    "an action with a paired read's captureId also uses up its observationId",
    async () => {
      const o = await observe();
      const canvas = find(o, "Canvas");
      const paired = await ok("macos_click", {
        observationId: o.observationId,
        elementId: canvas.elementId,
        includeScreenshot: true,
      });
      const image = paired.screenshot as {
        captureId: string;
        pixelWidth: number;
        pixelHeight: number;
        bounds: { x: number; y: number; width: number; height: number };
      };
      const target = center(canvas);
      await ok("macos_click", {
        observationId: image.captureId,
        x:
          ((target.x - image.bounds.x) * image.pixelWidth) / image.bounds.width,
        y:
          ((target.y - image.bounds.y) * image.pixelHeight) /
          image.bounds.height,
      });
      return await refused(
        "macos_click",
        { observationId: paired.observationId, elementId: canvas.elementId },
        "stale_observation",
      );
    },
  );
  // A control destroyed during the paired read is left out of it, not an incomplete read
  // (smoke-2 5649b5ef: Obsidian replaced the button it clicked).
  await check(
    "a paired read leaves out a control that vanished during it",
    async () => {
      await fixtureCommand("replacer");
      await until(
        () => state(),
        (value) => value.replacer === true,
        "replacer",
      );
      try {
        const o = await observe();
        const install = find(o, "Install", "AXButton");
        const raw = await client.callTool({
          name: "macos_click",
          arguments: {
            observationId: o.observationId,
            elementId: install.elementId,
            includeScreenshot: true,
          },
        });
        const reply = raw.structuredContent as Reply;
        assert.equal(reply.ok, true, JSON.stringify(reply.error));
        assert.equal((await state()).replaced, true);
        const shot = reply.data?.screenshot as { error?: unknown } | undefined;
        assert.equal(shot?.error, undefined, JSON.stringify(shot?.error));
        assert.equal(
          String(reply.data?.observationId).length,
          36,
          JSON.stringify(reply.data),
        );
        return { observationId: reply.data?.observationId };
      } finally {
        await fixtureCommand("closereplacer");
      }
    },
  );
  await check(
    "a capture that fails after the action leaves the action dispatched",
    async () => {
      const instance = await quitInstance("quit-clean");
      const o = await observe(String(instance.pid));
      const data = await ok("macos_menu", {
        action: "invoke",
        observationId: o.observationId,
        path: ["Native Actions Fixture", "Quit Native Actions Fixture"],
        includeScreenshot: true,
      });
      await instance.exited;
      assert.equal(data.status, "dispatched", JSON.stringify(data));
      const shot = data.screenshot as { error?: { code: string } } | undefined;
      assert.ok(shot?.error?.code, JSON.stringify(shot));
      return { screenshot: shot };
    },
  );
  // An app that quits in the middle of a click is reported as gone, never as a broken input
  // monitor (smoke-2 2c38b942: "Restore Accessibility access").
  await check(
    "an app that quits during a click is reported as terminated",
    async () => {
      const instance = await quitInstance("quit-clean");
      const o = await observe(String(instance.pid));
      const target = center(find(o, "Quit on press"));
      const reply = await call("macos_click", {
        observationId: o.observationId,
        ...target,
      });
      await instance.exited;
      const summary = String(
        (reply.data?.effect as { summary?: string } | undefined)?.summary ?? "",
      );
      assert.notEqual(reply.error?.code, "intervention_monitor_unavailable");
      assert.ok(
        reply.error?.code === "app_terminated" || /terminated/.test(summary),
        JSON.stringify(reply.error ?? reply.data).slice(0, 400),
      );
      return { code: reply.error?.code, summary };
    },
  );
  await check(
    "quit with unsaved changes reports the save prompt and forces nothing",
    async () => {
      const instance = await quitInstance("quit-dirty");
      const error = await refused(
        "macos_quit_app",
        { app: String(instance.pid), timeoutMs: 4000 },
        "quit_blocked",
      );
      const blockers = error?.details?.blockers as {
        kind: string;
        buttons?: string[];
      }[];
      assert.ok(
        blockers.some((item) => (item.buttons ?? []).includes("Don't Save")),
        JSON.stringify(blockers),
      );
      process.kill(instance.pid, 0);
      const s = await state("quit-dirty");
      assert.equal(s.alertShown, true);
      assert.equal(
        s.events.some((event) => event.kind === "save_prompt_answer"),
        false,
      );
      return {
        blockers,
        elapsedMs: error?.details?.elapsedMs,
        frontmostChanged: error?.details?.frontmostChanged,
      };
    },
  );
  await check("force: true quits the app with the save prompt", async () => {
    const instance = extraApps.at(-1);
    assert.ok(instance);
    const data = await ok("macos_quit_app", {
      app: String(instance.pid),
      force: true,
    });
    assert.equal(data.status, "terminated");
    assert.equal(data.forced, true);
    return data;
  });
  await check("quit refuses system UI and the worker itself", async () => {
    const dock = await refused(
      "macos_quit_app",
      { app: "com.apple.dock" },
      "app_protected",
    );
    // The worker's own process is refused for every tool (resolve: invalid_target) before the
    // quit-specific checks; cannot_quit_self covers other worker instances and the agent's host.
    const self = await refused(
      "macos_quit_app",
      { app: String(await workerPid()) },
      "invalid_target",
    );
    return { dock: dock?.code, self: self?.code };
  });
  unverified.push(
    `quitting the frontmost app (app_is_frontmost): ${foregroundSkipReason}`,
  );
  await focusKept("quit");

  // ---- 9. cua bindings ----
  await check(
    "cua typeText options, drag path, hover and contextMenu",
    async () => {
      await fixtureCommand("clear");
      await fixtureCommand("focus follow");
      const code = `
      var na = await cua.getApp(${JSON.stringify(app())});
      var typed = await na.typeText(${JSON.stringify(probeText)}, {disableSubstitutions: true});
      var guarded; try { await na.typeText("x", {mode: "replace"}); } catch (e) { guarded = String(e); }
      var hover; try { await na.hover([30, 300], {durationMs: 100}); } catch (e) { hover = String(e); }
      nodeRepl.write(JSON.stringify({typed, guarded, hover}));
    `;
      const result = await client.callTool({ name: "js", arguments: { code } });
      const text = (result.content as { type: string; text?: string }[])
        .map((item) => item.text ?? "")
        .join("\n");
      assert.equal(result.isError ?? false, false, text);
      assert.ok(text.includes("would_replace_content"), text);
      assert.ok(text.includes("hover_requires_foreground"), text);
      return text.slice(-1500);
    },
  );

  // ---- 10. The user's foreground and pointer ----
  await check("the user's foreground and pointer are untouched", async () => {
    const final = await ok("macos_permissions");
    const elapsed = (Date.now() - started) / 1000;
    const pointerSame =
      JSON.stringify(final.hardwarePointer) ===
      JSON.stringify(baseline.hardwarePointer);
    const userMovedPointer =
      Number(final.secondsSinceUserPointerMove) < elapsed;
    const s = await state();
    const activeEvents = s.events.filter((event) => event.active);
    const focus = assertUserFocusKept(userFront, "suite end");
    assert.equal(s.active, false);
    assert.equal(activeEvents.length, 0, JSON.stringify(activeEvents));
    assert.notEqual(final.frontmostPid, fixture?.pid);
    assert.ok(
      pointerSame || userMovedPointer,
      JSON.stringify({
        before: baseline.hardwarePointer,
        after: final.hardwarePointer,
      }),
    );
    assert.deepEqual(domainState(), userPrior);
    return {
      pointer: {
        before: baseline.hardwarePointer,
        after: final.hardwarePointer,
        unchanged: pointerSame,
        userMovedDuringRun: userMovedPointer,
      },
      focus,
    };
  });
  passed = checks.every((item) => item.ok);
} catch (error) {
  checks.push({
    name: "suite",
    ok: false,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  await call("turn_ended").catch(() => undefined);
  await client.close().catch(() => undefined);
  for (const instance of [fixture, ...extraApps]) instance?.kill();
  const shutdown = await queryWorker("shutdown_if_idle", socket).catch(
    (error) => String(error),
  );
  await Bun.sleep(300);
  // The fixture's own preference domain only.
  const leftover = journals();
  deleteFixtureDomain();
  const counts = {
    passed: checks.filter((item) => item.ok).length,
    failed: checks.filter((item) => !item.ok).length,
  };
  const os = execFileSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
  }).trim();
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        passed,
        blocked,
        counts,
        unverified,
        focus: { user: userFront, records: focusRecords },
        environment: { macOS: os, worker: workerApp, fixture: fixtureApp },
        substitutionTable,
        hoverTable,
        contextMenuTable,
        typingRows,
        menuInputTable,
        hardwareInterruptions,
        leftoverJournals: leftover,
        checks,
        calls,
        shutdown,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed,
      blocked,
      counts,
      artifact: resolve(dir, "result.json"),
    }),
  );
  process.exit(passed ? 0 : 1);
}
