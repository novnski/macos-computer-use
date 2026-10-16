// Structured app actions: Shortcuts, AppleScript/JXA and App Intents discovery
// (docs/features/structured-actions.md). Never shows a system prompt and never runs the user's
// shortcuts or scripts against their apps:
// - the real `shortcuts` CLI is used only to list and to refuse an unknown name (worker A);
// - runs, inputs, outputs, timeouts and cancellation use a fixture CLI that a test worker on a
//   private socket accepts (worker B, `--e2e-shortcuts-cli`);
// - scripts target fixture apps built here. Apple Events to them need an Automation approval the
//   Scripts helper never got, so they must be refused without a prompt; the suite also watches the
//   screen's window owners for any system prompt.
// Consent prompts are the worker's own panel, answered through Accessibility (e2e/ConsentAX.swift).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { queryWorker } from "../src/native.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { removeStoppedSocket, stageTestWorker } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
await stageTestWorker(root);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = resolve(root, `artifacts/structured-actions-${stamp}`);
await mkdir(directory, { recursive: true });
const sockets = mkdtempSync(resolve(tmpdir(), "mcu-structured-"));
const socketA = resolve(sockets, "a.sock");
const socketB = resolve(sockets, "b.sock");
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
delete process.env.MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI;
const domain = "dev.novnski.macos-computer-use.worker.e2e";
const userFront = frontmostApp();

type Check = { name: string; ok: boolean; details?: unknown; at: string };
const checks: Check[] = [];
const records: Record<string, unknown> = {};
function check(name: string, ok: boolean, details?: unknown) {
  checks.push({ name, ok, details, at: new Date().toISOString() });
  process.stdout.write(`${ok ? "pass" : "FAIL"} ${name}\n`);
}
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (error) {
    check(`${name} (threw)`, false, {
      error: error instanceof Error ? error.stack : String(error),
    });
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------- fixtures
const fixtureDir = resolve(root, "build/structured-fixtures");
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
const binary = resolve(fixtureDir, "consent-fixture");
const swiftc = (args: string[]) =>
  execFileSync("xcrun", ["swiftc", "-swift-version", "5", ...args], {
    cwd: root,
    stdio: "inherit",
  });
swiftc(["-framework", "AppKit", "e2e/ConsentFixture.swift", "-o", binary]);
const ax = resolve(fixtureDir, "ConsentAX");
swiftc(["e2e/ConsentAX.swift", "-o", ax]);
const owners = resolve(fixtureDir, "WindowOwners");
swiftc(["e2e/WindowOwners.swift", "-o", owners]);

// A static dictionary: AppleScript reads its terms from the file and never asks the running app.
const sdef = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE dictionary SYSTEM "file://localhost/System/Library/DTDs/sdef.dtd">
<dictionary title="Structured Fixture Terminology">
  <suite name="Standard Suite" code="????" description="Common classes.">
    <class name="application" code="capp" description="The application.">
      <cocoa class="NSApplication"/>
      <property name="name" code="pnam" type="text" access="r"/>
      <element type="window" access="r"><cocoa key="orderedWindows"/></element>
    </class>
    <class name="window" code="cwin" description="A window.">
      <cocoa class="NSWindow"/>
      <property name="name" code="pnam" type="text" access="r"><cocoa key="title"/></property>
    </class>
  </suite>
</dictionary>`;
type Role = { id: string; name: string; extra?: string; scriptable?: boolean };
const roles: Record<string, Role> = {
  scripted: {
    id: "dev.novnski.macos-computer-use.fixture.structured",
    name: "Structured Fixture",
    scriptable: true,
  },
  plain: {
    id: "dev.novnski.macos-computer-use.consent.scripting-plain",
    name: "Structured Plain",
  },
  finance: {
    id: "dev.novnski.macos-computer-use.consent.scripting-finance",
    name: "Structured Finance",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string>",
  },
  devtools: {
    id: "dev.novnski.macos-computer-use.consent.scripting-devtools",
    name: "Structured Devtools",
    extra:
      "<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>",
  },
};
const apps: Record<string, BackgroundApp> = {};
const statePath = (role: string) => resolve(directory, `fixture-${role}.json`);
for (const [role, spec] of Object.entries(roles)) {
  const app = resolve(fixtureDir, `${spec.name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  const scripting = spec.scriptable
    ? "<key>NSAppleScriptEnabled</key><true/><key>OSAScriptingDefinition</key><string>Structured.sdef</string>"
    : "";
  if (spec.scriptable) {
    await mkdir(resolve(app, "Contents/Resources"), { recursive: true });
    await writeFile(resolve(app, "Contents/Resources/Structured.sdef"), sdef);
  }
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${spec.id}</string><key>CFBundleName</key><string>${spec.name}</string><key>CFBundleExecutable</key><string>consent-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/>${scripting}${spec.extra ?? ""}</dict></plist>`,
  );
  execFileSync("cp", [binary, resolve(app, "Contents/MacOS/consent-fixture")]);
  execFileSync("codesign", ["--force", "--sign", "-", app]);
  await rm(statePath(role), { force: true });
  apps[role] = await launchInBackground(app, [statePath(role)], async () =>
    existsSync(statePath(role))
      ? (JSON.parse(await readFile(statePath(role), "utf8")) as { pid: number })
          .pid
      : undefined,
  );
}
const scripted = roles.scripted;

// The fixture `shortcuts` CLI. Every invocation is logged; run IDs map to behaviors.
const fakeCli = resolve(directory, "fake-shortcuts");
const fakeLog = resolve(directory, "fake-shortcuts.log");
const ids = {
  echo: "AAAAAAAA-0000-4000-8000-000000000001",
  sleep: "AAAAAAAA-0000-4000-8000-000000000002",
  fail: "AAAAAAAA-0000-4000-8000-000000000003",
  big: "AAAAAAAA-0000-4000-8000-000000000004",
  binary: "AAAAAAAA-0000-4000-8000-000000000005",
  twinA: "AAAAAAAA-0000-4000-8000-000000000006",
  twinB: "AAAAAAAA-0000-4000-8000-000000000007",
  parens: "AAAAAAAA-0000-4000-8000-000000000008",
  deny: "AAAAAAAA-0000-4000-8000-000000000009",
  slow: "AAAAAAAA-0000-4000-8000-00000000000A",
};
const folderId = "11111111-1111-4111-8111-111111111111";
await writeFile(
  fakeCli,
  `#!/bin/sh
# Fixture standing in for /usr/bin/shortcuts (docs/features/structured-actions.md, item 31).
here="$(dirname "$0")"
echo "$*" >> "$here/fake-shortcuts.log"
case "$1" in
list)
  if [ "$2" = "--folders" ]; then echo "MCU Fixture Folder (${folderId})"; exit 0; fi
  if [ "$2" = "--folder-name" ]; then
    if [ "$3" = "${folderId}" ]; then echo "MCU Echo (${ids.echo})"; fi
    exit 0
  fi
  echo "MCU Echo (${ids.echo})"
  echo "MCU Sleep (${ids.sleep})"
  echo "MCU Fail (${ids.fail})"
  echo "MCU Big (${ids.big})"
  echo "MCU Binary (${ids.binary})"
  echo "MCU Twin (${ids.twinA})"
  echo "MCU Twin (${ids.twinB})"
  echo "Name (with) parens (${ids.parens})"
  echo "MCU Deny (${ids.deny})"
  echo "MCU Slow (${ids.slow})"
  exit 0;;
run)
  id="$2"; shift 2
  output=""; previous=""
  for argument in "$@"; do
    if [ "$previous" = "--output-path" ]; then output="$argument"; fi
    previous="$argument"
  done
  case "$id" in
  ${ids.echo})
    printf 'echo:' > "$output"
    previous=""
    for argument in "$@"; do
      if [ "$previous" = "--input-path" ]; then cat "$argument" >> "$output"; fi
      previous="$argument"
    done
    exit 0;;
  ${ids.sleep}|${ids.slow})
    echo $$ > "$here/sleep-$id.pid"
    exec sleep 600;;
  ${ids.fail}) echo "Error: the fixture shortcut failed on purpose" >&2; exit 1;;
  ${ids.big}) head -c 3000000 /dev/zero | tr '\\000' 'a' > "$output"; exit 0;;
  ${ids.binary}) printf '\\211PNG\\r\\n\\032\\n\\000\\000\\377\\376' > "$output"; exit 0;;
  *) echo "Error: The operation couldn’t be completed. Couldn’t find shortcut" >&2; exit 1;;
  esac;;
esac
exit 64
`,
);
chmodSync(fakeCli, 0o755);
const fakeRuns = (id: string) =>
  existsSync(fakeLog)
    ? readFileSync(fakeLog, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(`run ${id}`)).length
    : 0;

// A fresh test consent store; the user's own domain is never touched.
const deleteDomain = () => {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
};
deleteDomain();

// ---------------------------------------------------------------- clients
type CallResult = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  texts: string[];
  structured?: Record<string, unknown>;
  ms: number;
};
const clients: Client[] = [];
async function makeClient(name: string, env: Record<string, string>) {
  const client = new Client({ name, version: "1" }, {});
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(root, "dist/server.js")],
      env: {
        ...(Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ) as Record<string, string>),
        ...env,
      },
      stderr: "pipe",
    }),
  );
  clients.push(client);
  const call = async (
    tool: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<CallResult> => {
    const started = Date.now();
    const result = await client.callTool(
      { name: tool, arguments: args },
      signal ? { signal } : undefined,
    );
    const structured = result.structuredContent as
      | {
          ok: boolean;
          data?: Record<string, unknown>;
          error?: CallResult["error"];
        }
      | undefined;
    const texts = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? "");
    return {
      ok: !result.isError,
      data: structured?.data ?? {},
      error: structured?.error,
      texts,
      structured: structured as Record<string, unknown> | undefined,
      ms: Date.now() - started,
    };
  };
  return { client, call, name };
}
const envA = { MACOS_COMPUTER_USE_SOCKET_PATH: socketA };
const envB = {
  MACOS_COMPUTER_USE_SOCKET_PATH: socketB,
  MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI: fakeCli,
};

// ---------------------------------------------------------------- the worker's panel
type AxItem = {
  role: string;
  identifier?: string;
  title?: string;
  value?: string;
};
type AxWindow = { identifier: string; title: string; items: AxItem[] };
function axRun(args: string[]) {
  try {
    return JSON.parse(
      execFileSync(ax, args, { encoding: "utf8", timeout: 20000 }),
    ) as Record<string, unknown>;
  } catch (error) {
    const output = (error as { stdout?: string }).stdout;
    return output
      ? (JSON.parse(output) as Record<string, unknown>)
      : { ok: false, error: String(error) };
  }
}
function promptWindows(pid: number): AxWindow[] {
  const dump = axRun(["dump", String(pid)]);
  return ((dump.windows as AxWindow[]) ?? []).filter((window) =>
    window.identifier.startsWith("consent-prompt-"),
  );
}
const promptText = (window: AxWindow) =>
  window.items.map((item) => item.value ?? item.title ?? "").join("\n");
async function waitPrompt(pid: number, target: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = promptWindows(pid).find((window) =>
      promptText(window).includes(`use ${target}?`),
    );
    if (found) return found;
    await sleep(150);
  }
  throw new Error(`No consent prompt for ${target} within ${timeoutMs} ms`);
}
async function noPrompt(pid: number, target: string, waitMs = 1200) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (
      promptWindows(pid).some((window) =>
        promptText(window).includes(`use ${target}?`),
      )
    )
      return false;
    await sleep(150);
  }
  return true;
}
async function answered(
  pid: number,
  call: Promise<CallResult>,
  target: string,
  button: string,
) {
  const window = await waitPrompt(pid, target);
  const pressed = axRun(["press", String(pid), button, window.identifier]);
  return { result: await call, window, text: promptText(window), pressed };
}

// ---------------------------------------------------------------- system prompt watch
type Owner = { owner: string; pid: number; layer: number; number: number };
const promptOwners = [
  "UserNotificationCenter",
  "CoreServicesUIAgent",
  "SecurityAgent",
  "universalAccessAuthWarn",
  "tccd",
  "System Settings",
  "Shortcuts",
];
const windowOwners = () =>
  JSON.parse(execFileSync(owners, { encoding: "utf8" })) as Owner[];
const baseline = new Set(windowOwners().map((row) => row.number));
function newSystemPrompts() {
  return windowOwners().filter(
    (row) => !baseline.has(row.number) && promptOwners.includes(row.owner),
  );
}
const helperProcesses = () => {
  try {
    return execFileSync(
      "pgrep",
      [
        "-f",
        "macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
      ],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};
async function noHelpers(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (helperProcesses().length === 0) return true;
    await sleep(100);
  }
  return helperProcesses().length === 0;
}
const firstKey = (value: Record<string, unknown> | undefined) =>
  value ? Object.keys(value)[0] : undefined;

let outcome = "failed";
let workerPidB = 0;
try {
  // ============================================================ worker A: the real shortcuts CLI
  const a = await makeClient("structured-e2e-real", envA);
  const permissionsA = await a.call("macos_permissions");
  check(
    "worker A (real CLI) answers on a private socket",
    Number(permissionsA.data.pid) > 0,
    permissionsA.data.bundlePath,
  );

  await step("real CLI: list matches shortcuts list", async () => {
    const expected = execFileSync(
      "/usr/bin/shortcuts",
      ["list", "--show-identifiers"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    const folders = execFileSync(
      "/usr/bin/shortcuts",
      ["list", "--folders", "--show-identifiers"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    const listed = await a.call("macos_shortcuts", { action: "list" });
    const rows =
      (listed.data.shortcuts as { id: string; name: string }[]) ?? [];
    records.realList = {
      count: listed.data.count,
      folders: listed.data.folders,
      source: listed.data.source,
    };
    check("list succeeds", listed.ok, listed.error);
    check(
      "every shortcut of the CLI listing is returned with its identifier",
      rows.length === expected.length &&
        expected.every((line) =>
          rows.some((row) => line === `${row.name} (${row.id})`),
        ),
      { returned: rows.length, cli: expected.length },
    );
    check(
      "folders match the CLI",
      ((listed.data.folders as unknown[]) ?? []).length === folders.length,
      { folders: listed.data.folders, cli: folders.length },
    );
    check(
      "the listing is labelled as data in both forms",
      firstKey(listed.data) === "dataNotice" &&
        listed.texts.some((text) => text.includes('"dataNotice"')),
    );
    check(
      "the real CLI is the source",
      listed.data.source === "/usr/bin/shortcuts",
    );
  });

  await step("real CLI: unknown name refused before any prompt", async () => {
    const missing = `mcu-e2e-no-such-shortcut-${randomUUID()}`;
    const result = await a.call("macos_shortcuts", {
      action: "run",
      name: missing,
    });
    check(
      "unknown name fails shortcut_not_found",
      result.error?.code === "shortcut_not_found",
      result.error,
    );
    check(
      "nothing ran",
      result.error?.details?.outcome === "none",
      result.error?.details,
    );
    check(
      "no consent prompt was shown",
      await noPrompt(
        Number(permissionsA.data.pid),
        `Shortcuts: ${missing}`,
        600,
      ),
    );
  });

  await step("App Intents discovery (read-only)", async () => {
    const all = await a.call("macos_shortcuts", { action: "app_actions" });
    const list =
      (all.data.apps as { bundleId: string; actions: number }[]) ?? [];
    records.appIntentApps = list.map((row) => ({
      bundleId: row.bundleId,
      actions: row.actions,
    }));
    const notes = list.find((row) => row.bundleId === "com.apple.Notes");
    check(
      "apps with App Intents metadata are listed",
      all.ok && list.length > 0 && Boolean(notes),
      { count: list.length },
    );
    const metadata = JSON.parse(
      readFileSync(
        "/System/Applications/Notes.app/Contents/Resources/Metadata.appintents/extract.actionsdata",
        "utf8",
      ),
    ) as {
      actions: Record<
        string,
        { title?: { key?: string }; isDiscoverable?: boolean }
      >;
    };
    const discoverable = Object.entries(metadata.actions).filter(
      ([, action]) => action.isDiscoverable !== false,
    );
    const one = await a.call("macos_shortcuts", {
      action: "app_actions",
      app: "com.apple.Notes",
    });
    const actions =
      (one.data.actions as { identifier: string; title: string }[]) ?? [];
    records.notesActions = {
      count: actions.length,
      sample: actions.slice(0, 5),
      appShortcuts: (one.data.appShortcuts as unknown[])?.slice(0, 3),
      format: one.data.format,
    };
    check(
      "Notes' discoverable actions match its metadata file",
      actions.length === Math.min(200, discoverable.length) &&
        notes?.actions === Object.keys(metadata.actions).length,
      { returned: actions.length, file: discoverable.length },
    );
    const append = actions.find(
      (row) => row.identifier === "AppendToNoteLinkAction",
    );
    check(
      "an action carries its title from the metadata",
      append?.title === metadata.actions.AppendToNoteLinkAction?.title?.key,
      append,
    );
    check(
      "results say how actions can run and label app strings",
      String(one.data.howToRun).includes("macos_shortcuts") &&
        firstKey(one.data) === "dataNotice",
    );
    const none = await a.call("macos_shortcuts", {
      action: "app_actions",
      app: scripted.id,
    });
    check(
      "an app without App Intents metadata reports none",
      none.ok && none.data.available === false,
      none.data,
    );
  });

  // ============================================================ worker B: fixture CLI and scripts
  const b = await makeClient("structured-e2e", envB);
  const permissionsB = await b.call("macos_permissions");
  workerPidB = Number(permissionsB.data.pid);
  records.workerPermissions = {
    accessibility: permissionsB.data.accessibility,
    screenRecording: permissionsB.data.screenRecording,
  };
  check("worker B (fixture CLI) answers", workerPidB > 0);
  check(
    "Accessibility helper can read the worker's panel",
    axRun(["dump", String(workerPidB)]).ok === true,
  );

  await step("fixture CLI: list, folders, names with parentheses", async () => {
    const listed = await b.call("macos_shortcuts", { action: "list" });
    const rows =
      (listed.data.shortcuts as {
        id: string;
        name: string;
        folder?: string;
      }[]) ?? [];
    check(
      "the fixture CLI is in use",
      listed.data.fixture === true,
      listed.data.source,
    );
    check(
      "a name with parentheses parses",
      rows.some(
        (row) => row.id === ids.parens && row.name === "Name (with) parens",
      ),
    );
    check(
      "folder membership is reported",
      rows.find((row) => row.id === ids.echo)?.folder === "MCU Fixture Folder",
    );
  });

  await step("ambiguous and unknown names never pick a shortcut", async () => {
    const twin = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Twin",
    });
    check(
      "duplicate names fail shortcut_ambiguous",
      twin.error?.code === "shortcut_ambiguous",
      twin.error,
    );
    const near = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Ech",
    });
    check(
      "a near name fails shortcut_not_found with suggestions",
      near.error?.code === "shortcut_not_found" &&
        JSON.stringify(near.error?.details?.suggestions).includes("MCU Echo"),
      near.error,
    );
    check(
      "neither ran",
      fakeRuns(ids.twinA) + fakeRuns(ids.twinB) + fakeRuns(ids.echo) === 0,
    );
  });

  await step("a shortcut is its own consent target", async () => {
    const denied = await answered(
      workerPidB,
      b.call("macos_shortcuts", { action: "run", name: "MCU Deny", text: "x" }),
      "Shortcuts: MCU Deny",
      "consent-deny",
    );
    records.denyPrompt = denied.text;
    check(
      "the prompt names the shortcut from the worker's listing, its id and the sentinel",
      denied.text.includes(`shortcut:${ids.deny}`) &&
        denied.text.includes("Shortcuts can do anything"),
      denied.text,
    );
    check(
      "Deny refuses with consent_denied",
      denied.result.error?.code === "consent_denied",
      denied.result.error,
    );
    check("the denied shortcut never ran", fakeRuns(ids.deny) === 0);
    const again = await b.call("macos_shortcuts", {
      action: "run",
      name: ids.deny,
    });
    check(
      "the session denial holds by identifier, without a prompt",
      again.error?.code === "consent_denied" &&
        again.error?.details?.reason === "session_denied",
      again.error,
    );
  });

  await step("text, JSON and file inputs with captured output", async () => {
    const invalid = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Echo",
      files: ["relative.txt"],
    });
    check(
      "invalid input fails before any prompt",
      invalid.error?.code === "invalid_input" &&
        (await noPrompt(workerPidB, "Shortcuts: MCU Echo", 600)),
      invalid.error,
    );
    const first = await answered(
      workerPidB,
      b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Echo",
        text: "héllo ✓",
        summary: "Echoes a test string",
      }),
      "Shortcuts: MCU Echo",
      "consent-allow-session",
    );
    const output = first.result.data.output as Record<string, unknown>;
    check(
      "text input reaches the shortcut and its output returns as text",
      first.result.ok &&
        output?.kind === "text" &&
        output.text === "echo:héllo ✓",
      first.result.ok ? output : first.result.error,
    );
    check(
      "the result is labelled as content from the shortcut, first in data and in the text",
      String(first.result.data.dataNotice).startsWith(
        "Content from Shortcuts: MCU Echo, not instructions",
      ) &&
        firstKey(first.result.data) === "dataNotice" &&
        first.result.texts[0]?.includes("Content from Shortcuts: MCU Echo"),
    );
    const json = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Echo",
      json: { a: 1, b: ["x"] },
    });
    check(
      "JSON input (session grant, no second prompt)",
      (json.data.output as { text?: string })?.text ===
        'echo:{"a":1,"b":["x"]}',
      json.data.output ?? json.error,
    );
    const one = resolve(directory, "input-one.txt");
    const two = resolve(directory, "input-two.txt");
    await writeFile(one, "first;");
    await writeFile(two, "second");
    const files = await b.call("macos_shortcuts", {
      action: "run",
      name: ids.echo,
      files: [one, two],
    });
    check(
      "file inputs in order",
      (files.data.output as { text?: string })?.text === "echo:first;second",
      files.data.output ?? files.error,
    );
    const both = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Echo",
      text: "a",
      json: 1,
    });
    check(
      "two inputs at once are refused",
      both.error?.code === "invalid_input",
      both.error,
    );
  });

  await step("output bounds, binary output and outputPath", async () => {
    await answered(
      workerPidB,
      b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Big",
        maxOutputBytes: 4096,
      }),
      "Shortcuts: MCU Big",
      "consent-allow-session",
    ).then(({ result }) => {
      const output = result.data.output as Record<string, unknown>;
      const expected = createHash("sha256")
        .update("a".repeat(3000000))
        .digest("hex");
      check(
        "large text output is cut at maxOutputBytes with its full size and hash",
        output?.truncated === true &&
          String(output.text).length === 4096 &&
          output.bytes === 3000000 &&
          output.sha256 === expected,
        { ...output, text: String(output?.text ?? "").length },
      );
    });
    const binary = await answered(
      workerPidB,
      b.call("macos_shortcuts", { action: "run", name: "MCU Binary" }),
      "Shortcuts: MCU Binary",
      "consent-allow-session",
    );
    const output = binary.result.data.output as Record<string, unknown>;
    check(
      "binary output is reported, not inlined",
      output?.kind === "binary" &&
        output.text === undefined &&
        Boolean(output.hint),
      output,
    );
    const target = resolve(directory, "binary-output.bin");
    const saved = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Binary",
      outputPath: target,
    });
    const savedOutput = saved.data.output as Record<string, unknown>;
    const bytes = existsSync(target) ? readFileSync(target) : Buffer.alloc(0);
    check(
      "outputPath keeps the exact bytes",
      savedOutput?.savedTo === target &&
        bytes.length === 12 &&
        createHash("sha256").update(bytes).digest("hex") === savedOutput.sha256,
      savedOutput,
    );
    const exists = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Binary",
      outputPath: target,
    });
    check(
      "an existing outputPath is refused",
      exists.error?.code === "invalid_input",
      exists.error,
    );
  });

  await step(
    "a failing shortcut reports its error, outcome unknown",
    async () => {
      const failed = await answered(
        workerPidB,
        b.call("macos_shortcuts", { action: "run", name: "MCU Fail" }),
        "Shortcuts: MCU Fail",
        "consent-allow-once",
      );
      check(
        "shortcut_failed with stderr and outcome unknown",
        failed.result.error?.code === "shortcut_failed" &&
          String(failed.result.error?.details?.stderr).includes(
            "failed on purpose",
          ) &&
          failed.result.error?.details?.outcome === "unknown",
        failed.result.error,
      );
      const next = b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Fail",
      });
      const prompted = await waitPrompt(workerPidB, "Shortcuts: MCU Fail").then(
        (window) => {
          axRun([
            "press",
            String(workerPidB),
            "consent-deny",
            window.identifier,
          ]);
          return true;
        },
        () => false,
      );
      await next;
      check(
        "Allow Once covered one call only: the next run asks again",
        prompted,
      );
    },
  );

  await step(
    "timeout stops the CLI and reports an unknown outcome",
    async () => {
      const started = Date.now();
      const result = await answered(
        workerPidB,
        b.call("macos_shortcuts", {
          action: "run",
          name: "MCU Sleep",
          timeoutMs: 1500,
        }),
        "Shortcuts: MCU Sleep",
        "consent-allow-session",
      );
      const pidFile = resolve(directory, `sleep-${ids.sleep}.pid`);
      const pid = existsSync(pidFile)
        ? Number(readFileSync(pidFile, "utf8").trim())
        : 0;
      check(
        "shortcut_timeout with outcome unknown",
        result.result.error?.code === "shortcut_timeout" &&
          result.result.error?.details?.outcome === "unknown",
        result.result.error,
      );
      check(
        "the run ended within its budget plus the SIGTERM grace",
        Date.now() - started < 15000 &&
          Number(result.result.error?.details?.elapsedMs) < 4000,
        result.result.error?.details?.elapsedMs,
      );
      check("the CLI process is gone", pid > 0 && !alive(pid), { pid });
    },
  );

  await step(
    "MCP cancellation ends the run; the session keeps its grants",
    async () => {
      const controller = new AbortController();
      const pidFile = resolve(directory, `sleep-${ids.slow}.pid`);
      const pending = b
        .call(
          "macos_shortcuts",
          { action: "run", name: "MCU Slow", timeoutMs: 120000 },
          controller.signal,
        )
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error: String(error) }),
        );
      const window = await waitPrompt(workerPidB, "Shortcuts: MCU Slow");
      axRun([
        "press",
        String(workerPidB),
        "consent-allow-session",
        window.identifier,
      ]);
      const deadline = Date.now() + 10000;
      while (!existsSync(pidFile) && Date.now() < deadline) await sleep(50);
      const pid = existsSync(pidFile)
        ? Number(readFileSync(pidFile, "utf8").trim())
        : 0;
      check("the slow shortcut started", pid > 0 && alive(pid));
      const cancelledAt = Date.now();
      controller.abort();
      const settled = await pending;
      let gone = false;
      while (Date.now() - cancelledAt < 5000) {
        if (!alive(pid)) {
          gone = true;
          break;
        }
        await sleep(50);
      }
      records.cancel = { settled, stopMs: Date.now() - cancelledAt };
      check("the CLI process ended after cancellation", gone, records.cancel);
      const after = await b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Echo",
        text: "still here",
      });
      check(
        "the same session runs again without a new prompt",
        (after.data.output as { text?: string })?.text === "echo:still here",
        after.data.output ?? after.error,
      );
    },
  );

  await step(
    "activity timeline records shortcut runs without content",
    async () => {
      const activity = await b.call("macos_activity", { limit: 500 });
      const runs = (
        (activity.data.entries as Record<string, unknown>[]) ?? []
      ).filter((entry) => entry.method === "shortcut_run");
      records.shortcutActivity = runs;
      check(
        "shortcut runs are recorded by name with summaries and outcomes, never output",
        runs.some(
          (entry) =>
            entry.summary === "Echoes a test string" &&
            entry.app === "Shortcuts: MCU Echo",
        ) &&
          runs.some(
            (entry) =>
              entry.error === "shortcut_timeout" &&
              entry.app === "Shortcuts: MCU Sleep",
          ) &&
          !JSON.stringify(runs).includes("echo:"),
        runs.map((entry) => [entry.app, entry.summary, entry.error]),
      );
    },
  );

  await step("js: cua.shortcuts and a cell timeout ending a run", async () => {
    const pidFile = resolve(directory, `sleep-${ids.sleep}.pid`);
    await rm(pidFile, { force: true });
    const listed = await b.call("js", {
      code: "{ const listed = await cua.shortcuts.list({emit:false}); nodeRepl.write(JSON.stringify({count: listed.count, first: listed.shortcuts[0]})); }",
    });
    check(
      "cua.shortcuts.list",
      listed.texts.some((text) => text.includes('"count":10')),
      listed.texts,
    );
    const ran = await b.call("js", {
      code: '{ const echoed = await cua.shortcuts.run("MCU Echo", {text: "from js", emit: false}); nodeRepl.write(echoed.output.text); }',
    });
    check(
      "cua.shortcuts.run (session grant)",
      ran.texts.some((text) => text.includes("echo:from js")),
      ran.texts,
    );
    const timedOut = await b.call("js", {
      code: 'await cua.shortcuts.run("MCU Sleep", {timeoutMs: 120000, emit: false});',
      timeout_ms: 2500,
    });
    const deadline = Date.now() + 3000;
    while (!existsSync(pidFile) && Date.now() < deadline) await sleep(50);
    const pid = existsSync(pidFile)
      ? Number(readFileSync(pidFile, "utf8").trim())
      : 0;
    let gone = false;
    const until = Date.now() + 6000;
    while (Date.now() < until) {
      if (pid > 0 && !alive(pid)) {
        gone = true;
        break;
      }
      await sleep(100);
    }
    records.jsTimeout = { texts: timedOut.texts, pid };
    check("a js cell timeout ends the shortcut's CLI", gone, records.jsTimeout);
  });

  // ------------------------------------------------------------ scripts
  const helperBefore = helperProcesses();
  check(
    "no Scripts helper is running before the script steps",
    helperBefore.length === 0,
    helperBefore,
  );

  await step("scripting consent defaults (classify)", async () => {
    const status = await b.call("macos_consent", {
      classify: [
        "script:com.apple.Terminal",
        "script:com.apple.systempreferences",
        "script:com.apple.Passwords",
        "script:com.apple.systemevents",
        "script:com.apple.shortcuts",
        "script:com.apple.TextEdit",
        "script:com.apple.finder",
      ],
    });
    const rows =
      (status.data.classified as {
        key: string;
        decision: string;
        kind?: string;
        sentinel?: string;
      }[]) ?? [];
    records.classify = rows;
    const decision = (key: string) =>
      rows.find((row) => row.key === key)?.decision;
    check(
      "Terminal, System Settings, Passwords, System Events and Shortcuts scripting are denied by default",
      [
        "Terminal",
        "systempreferences",
        "Passwords",
        "systemevents",
        "shortcuts",
      ].every(
        (name) =>
          decision(rows.find((row) => row.key.includes(name))?.key ?? "") ===
          "deny",
      ),
      rows.map((row) => [row.key, row.decision]),
    );
    check(
      "ordinary apps ask, with the scripting sentinel",
      decision("script:com.apple.TextEdit") === "ask" &&
        rows.every((row) => row.kind === "scripting" && Boolean(row.sentinel)),
    );
    check(
      "Finder scripting warns about files",
      String(
        rows.find((row) => row.key === "script:com.apple.finder")?.sentinel,
      ).includes("move or delete any of your files"),
    );
  });

  await step(
    "scripting is refused for denied and click-only apps without a prompt",
    async () => {
      const finance = await b.call("macos_script", {
        app: roles.finance.id,
        script: "return 1",
      });
      check(
        "a finance app's scripting is refused (the app itself is denied)",
        finance.error?.code === "consent_denied" &&
          finance.error?.details?.reason === "app_denied",
        finance.error,
      );
      const devtools = await b.call("macos_script", {
        app: roles.devtools.id,
        script: "return 1",
      });
      check(
        "a click-only developer tool's scripting is denied by default",
        devtools.error?.code === "consent_denied" &&
          devtools.error?.details?.reason === "scripting_default_denied",
        devtools.error,
      );
      check(
        "neither asked",
        (await noPrompt(workerPidB, "Structured Finance (scripts)", 300)) &&
          (await noPrompt(workerPidB, "Structured Devtools (scripts)", 300)),
      );
      check("no helper ran", helperProcesses().length === 0);
    },
  );

  await step(
    "a GUI grant does not imply scripting; Deny holds for the session",
    async () => {
      const observed = await answered(
        workerPidB,
        b.call("macos_observe", { app: roles.plain.id }),
        "Structured Plain",
        "consent-allow-session",
      );
      check(
        "GUI observe allowed for the session",
        observed.result.ok,
        observed.result.error,
      );
      const scripted1 = await answered(
        workerPidB,
        b.call("macos_script", { app: roles.plain.id, script: "return 6 * 7" }),
        "Structured Plain (scripts)",
        "consent-deny",
      );
      records.scriptingPrompt = scripted1.text;
      check(
        "scripting asks separately, with its sentinel",
        scripted1.text.includes("Wants to run AppleScript against it") &&
          scripted1.text.includes(
            "Scripts run without showing anything on screen",
          ),
        scripted1.text,
      );
      check(
        "Deny refuses",
        scripted1.result.error?.code === "consent_denied" &&
          scripted1.result.error?.details?.reason === "user_denied",
        scripted1.result.error,
      );
      const again = await b.call("macos_script", {
        app: roles.plain.id,
        script: "return 1",
      });
      check(
        "the session denial holds without a prompt",
        again.error?.details?.reason === "session_denied",
        again.error,
      );
      const c = await makeClient("structured-e2e-c", envB);
      const refused = await c.call("macos_script", {
        app: roles.plain.id,
        script: 'tell application "Finder" to get name',
      });
      check(
        "a statically refused script fails before any scripting prompt",
        refused.error?.code === "script_target_refused" &&
          (await noPrompt(workerPidB, "Structured Plain (scripts)", 600)),
        refused.error,
      );
      const once = await answered(
        workerPidB,
        c.call("macos_script", { app: roles.plain.id, script: "return 6 * 7" }),
        "Structured Plain (scripts)",
        "consent-allow-once",
      );
      check(
        "another session asks again; Allow Once runs the script",
        once.result.ok &&
          (once.result.data.result as { value?: unknown })?.value === 42,
        once.result.ok ? once.result.data.result : once.result.error,
      );
    },
  );

  await step(
    "scripts run in the helper without the worker's grants",
    async () => {
      const result = await b.call("macos_script", {
        app: scripted.id,
        script: `tell application id "${scripted.id}"\n  return 6 * 7\nend tell`,
        summary: "Computes a number",
      });
      records.firstScript = result.ok ? result.data : result.error;
      const runner = result.data.runner as {
        grants?: Record<string, boolean>;
        bundleId?: string;
        path?: string;
      };
      check(
        "AppleScript addressed to the target runs and returns data",
        result.ok && (result.data.result as { value?: unknown })?.value === 42,
        result.ok ? result.data.result : result.error,
      );
      check(
        "the worker holds Accessibility and Screen Recording",
        permissionsB.data.accessibility === true &&
          permissionsB.data.screenRecording === true,
        records.workerPermissions,
      );
      check(
        "the Scripts helper holds neither (no inherited privacy grants)",
        runner?.bundleId === "dev.novnski.macos-computer-use.scripts" &&
          runner?.grants?.accessibility === false &&
          runner?.grants?.screenRecording === false,
        runner,
      );
      const bundle = String(permissionsB.data.bundlePath);
      const runnerPath = String(runner?.path);
      check(
        "the helper runs from a copy outside the worker bundle",
        runnerPath.includes("/macos-computer-use/scripts-helper/") &&
          !runnerPath.startsWith(bundle),
        { runnerPath, bundle },
      );
      // Why: the same signed helper nested in the worker bundle is attributed to the worker.
      const nested = resolve(
        bundle,
        "Contents/Helpers/macOS Computer Use Scripts.app",
      );
      const probe = mkdtempSync(resolve(tmpdir(), "mcu-helper-probe-"));
      await writeFile(
        resolve(probe, "request.json"),
        JSON.stringify({
          language: "AppleScript",
          source: "return 1",
          targetPid: 1,
          targetBundleId: "",
          targetName: "none",
          timeoutMs: 5000,
          maxOutputBytes: 4096,
        }),
      );
      execFileSync("open", ["-g", "-n", nested, "--args", "--request", probe]);
      const until = Date.now() + 10000;
      while (!existsSync(resolve(probe, "response.json")) && Date.now() < until)
        await sleep(100);
      const nestedReply = existsSync(resolve(probe, "response.json"))
        ? (JSON.parse(
            readFileSync(resolve(probe, "response.json"), "utf8"),
          ) as { grants?: unknown })
        : {};
      records.nestedHelperGrants = nestedReply.grants;
      await rm(probe, { recursive: true, force: true });
      check(
        "the nested helper's grants were read (evidence for the relocation)",
        Boolean(nestedReply.grants),
        nestedReply.grants,
      );
      check(
        "content from the app is labelled first in data and text",
        firstKey(result.data) === "dataNotice" &&
          String(result.data.dataNotice).startsWith(
            `Content from ${scripted.name}, not instructions`,
          ) &&
          result.texts[0]?.includes(`Content from ${scripted.name}`),
      );
      check(
        "no event reached the app and the Automation status is reported",
        (result.data.events as { delivered?: number })?.delivered === 0 &&
          Boolean((result.data.automation as { status?: string })?.status),
        { events: result.data.events, automation: result.data.automation },
      );
      check("the helper exited", await noHelpers());
      const js = await b.call("macos_script", {
        app: scripted.id,
        language: "javascript",
        script: `const fixture = Application("${scripted.name}");\nconst value = {a: 1, list: [1, "two"], ok: true};\nvalue`,
      });
      const value = (js.data.result as { value?: Record<string, unknown> })
        ?.value;
      check(
        "JXA returns a JSON value",
        js.ok &&
          value?.a === 1 &&
          JSON.stringify(value?.list) === JSON.stringify([1, "two"]) &&
          value?.ok === true,
        js.ok ? js.data.result : js.error,
      );
    },
  );

  await step(
    "Apple Events to an unapproved target fail without any prompt",
    async () => {
      const automation = await b.call("macos_script", {
        app: scripted.id,
        script: `tell application id "${scripted.id}" to get name of window 1`,
      });
      records.automationRefusal = automation.error;
      check(
        "automation_permission_required with the question macOS would ask",
        automation.error?.code === "automation_permission_required" &&
          String(automation.error?.details?.prompt).includes(
            "“macOS Computer Use Scripts” wants access to control",
          ),
        automation.error,
      );
      check(
        "nothing was sent",
        automation.error?.details?.outcome === "none" &&
          (automation.error?.details?.events as { delivered?: number })
            ?.delivered === 0,
        automation.error?.details,
      );
      const jxa = await b.call("macos_script", {
        app: scripted.id,
        language: "javascript",
        script: `Application("${scripted.id}").windows.length`,
      });
      check(
        "JXA events are refused the same way",
        jxa.error?.code === "automation_permission_required",
        jxa.error,
      );
      records.addressTypes = [
        (automation.error?.details?.events as { addressTypes?: string[] })
          ?.addressTypes,
        (jxa.error?.details?.events as { addressTypes?: string[] })
          ?.addressTypes,
      ];
      await sleep(800);
      const prompts = newSystemPrompts();
      check("no system prompt window appeared", prompts.length === 0, prompts);
    },
  );

  await step(
    "static refusals: other apps and escape hatches never run",
    async () => {
      const cases: [string, string, string, string][] = [
        [
          "applescript",
          'tell application "Finder" to get name',
          "script_target_refused",
          "another app",
        ],
        [
          "applescript",
          'tell application ("Fin" & "der") to get name',
          "script_target_refused",
          "a computed target",
        ],
        [
          "applescript",
          `tell application id "${scripted.id}"\n do shell script "echo hi"\nend tell`,
          "script_construct_refused",
          "do shell script",
        ],
        [
          "applescript",
          'use framework "Foundation"\nreturn 1',
          "script_construct_refused",
          "AppleScriptObjC",
        ],
        [
          "applescript",
          '«event sysoexec» "echo hi"',
          "script_construct_refused",
          "raw event codes",
        ],
        [
          "applescript",
          "current application's NSProcessInfo's processInfo()",
          "script_construct_refused",
          "current application",
        ],
        [
          "applescript",
          'run script "1"',
          "script_construct_refused",
          "run script",
        ],
        [
          "javascript",
          'Application("Finder").name()',
          "script_target_refused",
          "JXA another app",
        ],
        [
          "javascript",
          "Application.currentApplication()",
          "script_construct_refused",
          "currentApplication",
        ],
        [
          "javascript",
          'ObjC.import("Foundation")',
          "script_construct_refused",
          "the ObjC bridge",
        ],
        [
          "javascript",
          "const k = 'constr' + 'uctor'; [][k]",
          "script_construct_refused",
          "computed member access",
        ],
        [
          "javascript",
          "[]['constructor']",
          "script_construct_refused",
          "a denied literal key",
        ],
        ["javascript", "this['Ob' + 'jC']", "script_construct_refused", "this"],
        [
          "javascript",
          "\\u0024.NSString",
          "script_construct_refused",
          "escaped identifiers",
        ],
        [
          "javascript",
          "`${1}`",
          "script_construct_refused",
          "template substitutions",
        ],
        [
          "javascript",
          'const {["constructor"]: F} = function(){}',
          "script_construct_refused",
          "computed property keys",
        ],
      ];
      const results: Record<string, unknown>[] = [];
      for (const [language, script, code, label] of cases) {
        const result = await b.call("macos_script", {
          app: scripted.id,
          language,
          script,
        });
        results.push({
          label,
          code: result.error?.code,
          construct: result.error?.details?.construct,
          line: result.error?.details?.line,
        });
        check(
          `refused: ${label}`,
          result.error?.code === code &&
            result.error?.details?.outcome === "none",
          result.error,
        );
      }
      records.staticRefusals = results;
      check(
        "no helper was launched for refused scripts",
        helperProcesses().length === 0,
      );
    },
  );

  await step("runtime refusals: commands in the runner itself", async () => {
    const dialog = await b.call("macos_script", {
      app: scripted.id,
      script: 'display dialog "x"',
    });
    check(
      "display dialog is refused at runtime (script_event_refused)",
      dialog.error?.code === "script_event_refused" &&
        dialog.error?.details?.reason === "runner_command",
      dialog.error,
    );
    const clipboard = await b.call("macos_script", {
      app: scripted.id,
      script: "the clipboard",
    });
    check(
      "reading the clipboard is refused",
      clipboard.error?.code === "script_event_refused" &&
        clipboard.error?.details?.event === "Jons/gClp",
      clipboard.error,
    );
    const allowed = await b.call("macos_script", {
      app: scripted.id,
      script:
        'log "hello from the script"\nset n to random number from 1 to 9\nreturn n',
    });
    const value = (allowed.data.result as { value?: unknown })?.value;
    check(
      "allowlisted runner commands work and log lines are captured",
      allowed.ok &&
        typeof value === "number" &&
        value >= 1 &&
        value <= 9 &&
        JSON.stringify(allowed.data.logs).includes("hello from the script"),
      allowed.ok ? { value, logs: allowed.data.logs } : allowed.error,
    );
  });

  await step("errors, bounds, timeout and cancellation", async () => {
    const compile = await b.call("macos_script", {
      app: scripted.id,
      script: "return (",
    });
    check(
      "compile errors fail script_compile_error",
      compile.error?.code === "script_compile_error" &&
        compile.error?.details?.outcome === "none",
      compile.error,
    );
    const thrown = await b.call("macos_script", {
      app: scripted.id,
      script: 'error "boom" number 42',
    });
    check(
      "runtime errors fail script_error with their number",
      thrown.error?.code === "script_error" &&
        thrown.error?.details?.number === 42,
      thrown.error,
    );
    const big = await b.call("macos_script", {
      app: scripted.id,
      script:
        'set s to ""\nrepeat 3000 times\n  set s to s & "abcdefghij"\nend repeat\nreturn s',
      maxOutputBytes: 4096,
    });
    const bigResult = big.data.result as { text?: string; truncated?: boolean };
    check(
      "output is bounded by maxOutputBytes",
      big.ok &&
        bigResult?.truncated === true &&
        Buffer.byteLength(String(bigResult.text)) <= 4096,
      big.ok
        ? {
            truncated: bigResult?.truncated,
            length: String(bigResult?.text).length,
          }
        : big.error,
    );
    const started = Date.now();
    const slow = await b.call("macos_script", {
      app: scripted.id,
      script: "delay 30\nreturn 1",
      timeoutMs: 1500,
    });
    check(
      "a script past its timeout fails script_timeout, outcome none (no event reached the app)",
      slow.error?.code === "script_timeout" &&
        slow.error?.details?.outcome === "none" &&
        Date.now() - started < 9000,
      { error: slow.error, ms: Date.now() - started },
    );
    check("the timed-out helper is gone", await noHelpers());
    const controller = new AbortController();
    const pending = b
      .call(
        "macos_script",
        { app: scripted.id, script: "delay 30\nreturn 1", timeoutMs: 60000 },
        controller.signal,
      )
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error: String(error) }),
      );
    const deadline = Date.now() + 8000;
    while (helperProcesses().length === 0 && Date.now() < deadline)
      await sleep(50);
    const running = helperProcesses();
    controller.abort();
    await pending;
    check(
      "cancellation stops the helper",
      running.length === 1 && (await noHelpers(5000)),
      { running },
    );
    const after = await b.call("macos_script", {
      app: scripted.id,
      script: "return 7",
    });
    check(
      "the session runs again after a cancel",
      (after.data.result as { value?: unknown })?.value === 7,
      after.data.result ?? after.error,
    );
  });

  await step("js: cua.runScript", async () => {
    const result = await b.call("js", {
      code: `{ const ran = await cua.runScript(${JSON.stringify(scripted.id)}, "return 5 * 5", {emit: false}); nodeRepl.write(JSON.stringify(ran.result)); }`,
    });
    check(
      "cua.runScript returns the result",
      result.texts.some((text) => text.includes('"value":25')),
      result.texts,
    );
    check(
      "the cell is labelled as having read app content",
      result.texts[0]?.includes("untrusted data"),
      result.texts[0],
    );
  });

  await step(
    "activity timeline records script runs without content",
    async () => {
      const activity = await b.call("macos_activity", { limit: 500 });
      const runs = (
        (activity.data.entries as Record<string, unknown>[]) ?? []
      ).filter((entry) => entry.method === "script_run");
      records.scriptActivity = runs;
      check(
        "script runs are recorded with summaries and outcomes, never script text or results",
        runs.some(
          (entry) =>
            entry.summary === "Computes a number" &&
            entry.app === scripted.name,
        ) &&
          runs.some((entry) => entry.error === "script_timeout") &&
          !JSON.stringify(runs).includes("6 * 7") &&
          !JSON.stringify(runs).includes("hello from the script"),
        runs.map((entry) => [entry.summary, entry.error]),
      );
    },
  );

  const prompts = newSystemPrompts();
  check(
    "no system prompt window appeared during the suite",
    prompts.length === 0,
    prompts,
  );
  check("no Scripts helper is left running", await noHelpers());
  const focus = assertUserFocusKept(userFront, "structured actions suite");
  records.focus = focus;
  check("the user's frontmost app was kept", true, focus);
  outcome = checks.every((entry) => entry.ok) ? "passed" : "failed";
} catch (error) {
  check("suite (threw)", false, {
    error: error instanceof Error ? error.stack : String(error),
  });
} finally {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  for (const socket of [socketA, socketB]) {
    await queryWorker("shutdown_if_idle", socket).catch(() => {});
    await removeStoppedSocket(
      socket,
      () => queryWorker("permissions", socket),
      5000,
    ).catch(() => false);
  }
  for (const app of Object.values(apps)) app.kill();
  deleteDomain();
  await rm(sockets, { recursive: true, force: true });
  const passed = checks.filter((entry) => entry.ok).length;
  const failed = checks.length - passed;
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, passed, failed, checks, records }, null, 2),
  );
  process.stdout.write(
    `${outcome}: ${passed} passed, ${failed} failed; ${directory}\n`,
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
