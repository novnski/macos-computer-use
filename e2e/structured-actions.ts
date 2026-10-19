// Structured app actions: Shortcuts, AppleScript/JXA and App Intents discovery
// (docs/features/structured-actions.md). Never shows a system prompt and never runs the user's
// shortcuts or scripts against their apps:
// - the real `shortcuts` CLI is used only to list and to refuse an unknown name (worker A);
// - runs, inputs, outputs, timeouts and cancellation use a fixture CLI that a test worker on a
//   private socket accepts (worker B, `--e2e-shortcuts-cli`);
// - scripts target fixture apps built and signed here. Apple Events to them need an Automation
//   approval the Scripts helper never got, so they must be refused without a prompt; a screen
//   watcher (e2e/prompt-watch.ts) proves no permission, security or Gatekeeper window appeared.
// App rules are off by default (docs/features/consent.md): runs need no consent answer. The last
// step turns the rules on through the test worker's invisible Apps view and checks that scripts
// then follow their target app's rules, without any visible prompt.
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
import { startPromptWatch } from "./prompt-watch.js";
import { signForTests } from "./sign.js";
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
signForTests(ax);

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
  signForTests(app);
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

// ---------------------------------------------------------------- the worker's own windows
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
const consentPrompts = (pid: number) =>
  ((axRun(["dump", String(pid)]).windows as AxWindow[]) ?? []).filter(
    (window) => window.identifier.startsWith("consent-prompt-"),
  );

// ---------------------------------------------------------------- system prompt watch
const watch = await startPromptWatch(root, [
  "dev.novnski.macos-computer-use.worker",
  "dev.novnski.macos-computer-use.scripts",
]);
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
const outputOf = (result: CallResult) =>
  result.data.output as Record<string, unknown> | undefined;
const scriptValue = (result: CallResult) =>
  (result.data.result as { value?: unknown } | undefined)?.value;
async function waitForPid(file: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) && Date.now() < deadline) await sleep(50);
  return existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0;
}
async function gone(pid: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pid > 0 && !alive(pid)) return true;
    await sleep(50);
  }
  return pid > 0 && !alive(pid);
}

let outcome = "failed";
let workerPidB = 0;
let appsViewOpenedAt = 0;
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

  await step("real CLI: an unknown name is refused, nothing runs", async () => {
    const missing = `mcu-e2e-no-such-shortcut-${randomUUID()}`;
    const result = await a.call("macos_shortcuts", {
      action: "run",
      name: missing,
    });
    check(
      "unknown name fails shortcut_not_found, outcome none",
      result.error?.code === "shortcut_not_found" &&
        result.error?.details?.outcome === "none",
      result.error,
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
  const consent = await b.call("macos_consent");
  check(
    "app rules are off by default",
    (consent.data.settings as { enforced?: boolean })?.enforced === false,
    consent.data.settings,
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

  await step("text, JSON and file inputs with captured output", async () => {
    const invalid = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Echo",
      files: ["relative.txt"],
    });
    check(
      "a relative input file is refused before anything runs",
      invalid.error?.code === "invalid_input" && fakeRuns(ids.echo) === 0,
      invalid.error,
    );
    const first = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Echo",
      text: "héllo ✓",
      summary: "Echoes a test string",
    });
    check(
      "text input reaches the shortcut and its output returns as text, with no consent prompt",
      first.ok &&
        outputOf(first)?.kind === "text" &&
        outputOf(first)?.text === "echo:héllo ✓" &&
        consentPrompts(workerPidB).length === 0,
      first.ok ? outputOf(first) : first.error,
    );
    check(
      "the result is labelled as content from the shortcut, first in data and in the text",
      String(first.data.dataNotice).startsWith(
        "Content from Shortcuts: MCU Echo, not instructions",
      ) &&
        firstKey(first.data) === "dataNotice" &&
        first.texts[0]?.includes("Content from Shortcuts: MCU Echo"),
    );
    const json = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Echo",
      json: { a: 1, b: ["x"] },
    });
    check(
      "JSON input",
      outputOf(json)?.text === 'echo:{"a":1,"b":["x"]}',
      outputOf(json) ?? json.error,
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
      "file inputs in order, by identifier",
      outputOf(files)?.text === "echo:first;second",
      outputOf(files) ?? files.error,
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

  // A shortcut can change any app and returns no observation: every app waits for a look before
  // an observation-free command (tool-loop.md, section 14; review of e51d009).
  await step(
    "after a shortcut, an observation-free command waits for a look",
    async () => {
      const target = String(apps.scripted.pid);
      await b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Echo",
        text: "x",
      });
      const waiting = await b.call("macos_menu", {
        action: "invoke",
        app: target,
        path: ["No Such Menu", "No Such Command"],
      });
      check(
        "refused before anything is read or sent",
        waiting.error?.code === "observation_required",
        waiting.error,
      );
      await b.call("macos_observe", { app: target, limit: 5 });
      const after = await b.call("macos_menu", {
        action: "invoke",
        app: target,
        path: ["No Such Menu", "No Such Command"],
      });
      check(
        "after a look the command gets past the gate",
        after.error !== undefined &&
          after.error.code !== "observation_required",
        after.error,
      );
    },
  );

  await step("output bounds, binary output and outputPath", async () => {
    const big = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Big",
      maxOutputBytes: 4096,
    });
    const bigOutput = outputOf(big);
    const expected = createHash("sha256")
      .update("a".repeat(3000000))
      .digest("hex");
    check(
      "large text output is cut at maxOutputBytes with its full size and hash",
      bigOutput?.truncated === true &&
        String(bigOutput.text).length === 4096 &&
        bigOutput.bytes === 3000000 &&
        bigOutput.sha256 === expected,
      { ...bigOutput, text: String(bigOutput?.text ?? "").length },
    );
    const binary = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Binary",
    });
    check(
      "binary output is reported, not inlined",
      outputOf(binary)?.kind === "binary" &&
        outputOf(binary)?.text === undefined &&
        Boolean(outputOf(binary)?.hint),
      outputOf(binary),
    );
    const target = resolve(directory, "binary-output.bin");
    const saved = await b.call("macos_shortcuts", {
      action: "run",
      name: "MCU Binary",
      outputPath: target,
    });
    const savedOutput = outputOf(saved);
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
      const failed = await b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Fail",
      });
      check(
        "shortcut_failed with stderr and outcome unknown",
        failed.error?.code === "shortcut_failed" &&
          String(failed.error?.details?.stderr).includes("failed on purpose") &&
          failed.error?.details?.outcome === "unknown",
        failed.error,
      );
    },
  );

  await step(
    "timeout stops the CLI and reports an unknown outcome",
    async () => {
      const started = Date.now();
      const result = await b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Sleep",
        timeoutMs: 1500,
      });
      const pid = await waitForPid(
        resolve(directory, `sleep-${ids.sleep}.pid`),
        100,
      );
      check(
        "shortcut_timeout with outcome unknown",
        result.error?.code === "shortcut_timeout" &&
          result.error?.details?.outcome === "unknown",
        result.error,
      );
      check(
        "the run ended within its budget plus the SIGTERM grace",
        Date.now() - started < 8000 &&
          Number(result.error?.details?.elapsedMs) < 4000,
        result.error?.details?.elapsedMs,
      );
      check("the CLI process is gone", pid > 0 && !alive(pid), { pid });
    },
  );

  await step(
    "MCP cancellation ends the run; the session keeps its connection",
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
      const pid = await waitForPid(pidFile, 10000);
      check("the slow shortcut started", pid > 0 && alive(pid));
      const cancelledAt = Date.now();
      controller.abort();
      const settled = await pending;
      const ended = await gone(pid, 5000);
      records.cancel = { settled, stopMs: Date.now() - cancelledAt };
      check("the CLI process ended after cancellation", ended, records.cancel);
      const after = await b.call("macos_shortcuts", {
        action: "run",
        name: "MCU Echo",
        text: "still here",
      });
      check(
        "the same session runs again",
        outputOf(after)?.text === "echo:still here",
        outputOf(after) ?? after.error,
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
      code: "const listedShortcuts = await cua.shortcuts.list({emit:false}); nodeRepl.write(JSON.stringify({count: listedShortcuts.count, first: listedShortcuts.shortcuts[0]}));",
    });
    check(
      "cua.shortcuts.list",
      listed.texts.some((text) => text.includes('"count":9')),
      listed.texts,
    );
    const ran = await b.call("js", {
      code: 'const echoedShortcut = await cua.shortcuts.run("MCU Echo", {text: "from js", emit: false}); nodeRepl.write(echoedShortcut.output.text);',
    });
    check(
      "cua.shortcuts.run",
      ran.texts.some((text) => text.includes("echo:from js")),
      ran.texts,
    );
    const timedOut = await b.call("js", {
      code: 'await cua.shortcuts.run("MCU Sleep", {timeoutMs: 120000, emit: false});',
      timeout_ms: 2500,
    });
    const pid = await waitForPid(pidFile, 3000);
    const ended = await gone(pid, 6000);
    records.jsTimeout = { texts: timedOut.texts, pid };
    check(
      "a js cell timeout ends the shortcut's CLI",
      ended,
      records.jsTimeout,
    );
  });

  // ------------------------------------------------------------ scripts
  const helperBefore = helperProcesses();
  check(
    "no Scripts helper is running before the script steps",
    helperBefore.length === 0,
    helperBefore,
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
        "AppleScript addressed to the target runs and returns data, with no consent prompt",
        result.ok &&
          scriptValue(result) === 42 &&
          consentPrompts(workerPidB).length === 0,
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
      // Calendar, Reminders, Contacts, Photos and Music need their own privacy permission besides
      // Automation; without these descriptions macOS denies the helper silently (item 32).
      const plist = JSON.parse(
        execFileSync(
          "plutil",
          [
            "-convert",
            "json",
            "-o",
            "-",
            resolve(runnerPath, "Contents/Info.plist"),
          ],
          { encoding: "utf8" },
        ),
      ) as Record<string, unknown>;
      const usageKeys = [
        "NSAppleEventsUsageDescription",
        "NSCalendarsUsageDescription",
        "NSCalendarsFullAccessUsageDescription",
        "NSRemindersUsageDescription",
        "NSRemindersFullAccessUsageDescription",
        "NSContactsUsageDescription",
        "NSPhotoLibraryUsageDescription",
        "NSAppleMusicUsageDescription",
      ];
      const missingUsage = usageKeys.filter(
        (key) => typeof plist[key] !== "string" || !String(plist[key]).trim(),
      );
      records.helperUsageKeys = { missing: missingUsage };
      check(
        "the helper declares Automation, Calendars, Reminders, Contacts, Photos and Music usage descriptions",
        missingUsage.length === 0 && plist.LSBackgroundOnly === true,
        { missingUsage, backgroundOnly: plist.LSBackgroundOnly },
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
          ) as {
            grants?: unknown;
          })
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
      const value = scriptValue(js) as Record<string, unknown> | undefined;
      check(
        "JXA returns a JSON value",
        js.ok &&
          value?.a === 1 &&
          JSON.stringify(value?.list) === JSON.stringify([1, "two"]) &&
          value?.ok === true,
        js.ok ? js.data.result : js.error,
      );
      const finance = await b.call("macos_script", {
        app: roles.finance.id,
        script: "return 1",
      });
      check(
        "with app rules off a finance-category app's script runs too (the client approved the call)",
        finance.ok && scriptValue(finance) === 1,
        finance.ok ? finance.data.result : finance.error,
      );
    },
  );
  // A script changes its app where no look showed it: an observation-free plain key waits for the
  // next look (review of 354cadd).
  await step(
    "a script that ran makes the last look stale for a plain key",
    async () => {
      await b.call("macos_observe", { app: scripted.id, limit: 5 });
      const ran = await b.call("macos_script", {
        app: scripted.id,
        script: `tell application id "${scripted.id}"\n  return 6 * 7\nend tell`,
        summary: "Computes a number",
      });
      const key = await b.call("macos_press_key", {
        app: scripted.id,
        key: "return",
      });
      check(
        "a plain key after a script that ran waits for a look",
        ran.ok &&
          !key.ok &&
          key.error?.code === "observation_required" &&
          /a script ran in it/.test(String(key.error?.message)),
        key.ok ? key.data : key.error,
      );
    },
  );

  await step(
    "Apple Events reach the target only as macOS allows, never with a prompt",
    async () => {
      // macOS decides: the helper and the fixtures are signed by the same team (signForTests),
      // which macOS reported as authorized; an ad-hoc signed fixture reported not_determined
      // (docs/features/structured-actions.md, Verification). Either way nothing may prompt.
      const probe = await b.call("macos_script", {
        app: scripted.id,
        script: "return 0",
      });
      const status = (probe.data.automation as { status?: string })?.status;
      records.automationStatus = status;
      check(
        "the Automation status for the target is reported without asking",
        typeof status === "string" &&
          (probe.data.automation as { prompted?: boolean })?.prompted === false,
        probe.data.automation,
      );
      const event = await b.call("macos_script", {
        app: scripted.id,
        script: `tell application id "${scripted.id}" to get name of window 1`,
      });
      records.automationEvent = event.ok ? event.data : event.error;
      const events = (
        event.ok ? event.data.events : event.error?.details?.events
      ) as { delivered?: number; addressTypes?: string[] } | undefined;
      records.addressTypes = events?.addressTypes;
      if (status === "authorized") {
        check(
          "an authorized target receives the event and its answer returns as data",
          event.ok &&
            scriptValue(event) === "Consent structured" &&
            events?.delivered === 1,
          event.ok ? event.data.result : event.error,
        );
      } else {
        check(
          "an unapproved target fails automation_permission_required with macOS's question, nothing sent",
          event.error?.code === "automation_permission_required" &&
            String(event.error?.details?.prompt).includes(
              "“macOS Computer Use Scripts” wants access to control",
            ) &&
            event.error?.details?.outcome === "none" &&
            events?.delivered === 0,
          event.error,
        );
      }
      const jxa = await b.call("macos_script", {
        app: scripted.id,
        language: "javascript",
        script: `Application("${scripted.id}").windows[0].name()`,
      });
      records.jxaEvent = jxa.ok ? jxa.data : jxa.error;
      check(
        status === "authorized"
          ? "JXA events reach an authorized target the same way"
          : "JXA events to an unapproved target are refused the same way",
        status === "authorized"
          ? jxa.ok && scriptValue(jxa) === "Consent structured"
          : jxa.error?.code === "automation_permission_required",
        jxa.ok ? jxa.data.result : jxa.error,
      );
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
          "a refused literal key",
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

  await step(
    "read-only Standard Additions and class names that start with application",
    async () => {
      const home = `${process.env.HOME}/`;
      // Round 3, dcd13aac: `path to` in a tell block went to the target and was refused.
      const cases: [string, string][] = [
        ["path to, at top level", "return POSIX path of (path to home folder)"],
        [
          "path to, inside a tell block to the target",
          `tell application id "${scripted.id}" to return POSIX path of (path to home folder)`,
        ],
        [
          "current date and offset inside a tell block",
          `tell application id "${scripted.id}"\nset d to current date\nreturn (offset of "b" in "abc") as text\nend tell`,
        ],
      ];
      const values: Record<string, unknown> = {};
      for (const [label, script] of cases) {
        const result = await b.call("macos_script", {
          app: scripted.id,
          script,
        });
        values[label] = result.ok ? scriptValue(result) : result.error;
        check(
          `allowed: ${label}`,
          result.ok &&
            (label.startsWith("path to")
              ? scriptValue(result) === home
              : scriptValue(result) === "2"),
          result.ok ? result.data.result : result.error,
        );
      }
      records.readOnlyAdditions = values;
      // Round 3, 5457a409 and 71479950: Finder's `application file` was refused as an application
      // reference. These names pass the static check. The first three end in a syntax error, so
      // nothing compiled from a dictionary the fixture lacks ever runs (no app is looked up).
      const classNames = [
        `tell application id "${scripted.id}" to exists application file "Keynote.app" +`,
        `tell application id "${scripted.id}" to exists application file id "com.apple.iWork.Keynote" +`,
        `tell application id "${scripted.id}" to count application processes +`,
        "return POSIX path of (path to application support from user domain)",
        `tell application id "${scripted.id}"\nignoring application responses\nget name\nend ignoring\nend tell`,
      ];
      const codes: unknown[] = [];
      for (const script of classNames) {
        const result = await b.call("macos_script", {
          app: scripted.id,
          script,
        });
        codes.push(result.ok ? "ok" : result.error?.code);
      }
      records.applicationClassNames = codes;
      check(
        "application file, application process, application support and application responses are not application references",
        codes.slice(0, 3).every((code) => code === "script_compile_error") &&
          codes[3] === "ok" &&
          codes[4] !== "script_target_refused",
        codes,
      );
      // A class word used as a name cannot reach the class-word skip (review of 56dc0c8): declaring
      // it is refused, and `tell application process` is still a reference.
      const named: [string, string][] = [
        [
          'property process : "Finder"\nset a to application process of me\ntell a\nget name\nend tell',
          "script_construct_refused",
        ],
        [
          'set process to "Finder"\ntell application process\nget name\nend tell',
          "script_construct_refused",
        ],
        [
          'set processes to "Finder"\ntell application processes to get name',
          "script_construct_refused",
        ],
        [
          'repeat with file in {"Finder"}\ntell application file to get name\nend repeat',
          "script_construct_refused",
        ],
        [
          "tell application process\nget name\nend tell",
          "script_target_refused",
        ],
        // `of` after the class word on its own: a pipe-quoted name the declaration check skips.
        [
          'set |process| to "Finder"\nget name of (application process of me)',
          "script_target_refused",
        ],
        [
          'copy {"Finder"} to {process}\nget name of (application process of me)',
          "script_construct_refused",
        ],
      ];
      const namedCodes: unknown[] = [];
      for (const [script, code] of named) {
        const result = await b.call("macos_script", {
          app: scripted.id,
          script,
        });
        namedCodes.push(result.ok ? "ok" : result.error?.code);
        check(
          `refused before running: ${script.split("\n")[0]}`,
          result.error?.code === code &&
            result.error?.details?.outcome === "none",
          result.error ?? result.data,
        );
      }
      records.classWordNames = namedCodes;
      // A record label is not a declaration: Finder's `set {name:n, file type:t} to …` idiom.
      const record = await b.call("macos_script", {
        app: scripted.id,
        script:
          'set {name:n, file type:t} to {name:"a", file type:"b"}\nreturn n',
      });
      check(
        "a record label such as file type: is not refused as a declaration",
        record.error?.code !== "script_construct_refused",
        record.ok ? record.data.result : record.error,
      );
      const other = await b.call("macos_script", {
        app: scripted.id,
        script: 'tell application "Finder" to get name',
      });
      check(
        "another app is still refused",
        other.error?.code === "script_target_refused",
        other.error,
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
    // activate is answered as done without being sent: the script goes on, nothing comes forward.
    const activated = await b.call("macos_script", {
      app: scripted.id,
      script: `tell application id "${scripted.id}" to activate\nreturn 7`,
    });
    check(
      "activate is skipped, not refused, and the script goes on",
      activated.ok === true &&
        scriptValue(activated) === 7 &&
        JSON.stringify(
          (activated.data as { activationSkipped?: unknown }).activationSkipped,
        ).includes("misc/actv"),
      activated.error ?? activated.data,
    );
    check(
      "the skipped activate brought nothing forward",
      frontmostApp().bundleId !== scripted.id,
      frontmostApp(),
    );
    const allowed = await b.call("macos_script", {
      app: scripted.id,
      script:
        'log "hello from the script"\nset n to random number from 1 to 9\nreturn n',
    });
    const value = scriptValue(allowed);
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
    // The helper's timer and its script can reply at the same moment; the loser used to exit before
    // the winner's reply was written (round 3, b54a5de1: script_runner_failed). A script that ends
    // right at its timeout gets either answer, never a missing reply.
    const racing: unknown[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const result = await b.call("macos_script", {
        app: scripted.id,
        script: "delay 1\nreturn 1",
        timeoutMs: 1000,
      });
      // The worker's own answer for a missing reply carries details.source "worker_fallback":
      // the helper itself must have replied every time.
      racing.push(
        result.ok
          ? scriptValue(result)
          : result.error?.details?.source === "worker_fallback"
            ? "missing_reply"
            : result.error?.code,
      );
    }
    records.timeoutRace = racing;
    check(
      "a script ending at its timeout answers its value or the helper's script_timeout, never a missing reply",
      racing.every((value) => value === 1 || value === "script_timeout"),
      racing,
    );
    const walk = await b.call("macos_script", {
      app: scripted.id,
      script: "-- every file of entire contents of home\ndelay 30\nreturn 1",
      timeoutMs: 1500,
    });
    check(
      "a timed-out script that walks entire contents points to Node's fs",
      walk.error?.code === "script_timeout" &&
        String(walk.error?.message).includes("Node's fs"),
      walk.error,
    );
    const recovered = await b.call("macos_script", {
      app: scripted.id,
      script: "return 5",
    });
    check(
      "the next script after timeouts runs",
      recovered.ok && scriptValue(recovered) === 5,
      recovered.ok ? recovered.data.result : recovered.error,
    );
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
      scriptValue(after) === 7,
      after.data.result ?? after.error,
    );
  });

  await step("js: cua.runScript", async () => {
    const result = await b.call("js", {
      code: `const ranScript = await cua.runScript(${JSON.stringify(scripted.id)}, "return 5 * 5", {emit: false}); nodeRepl.write(JSON.stringify(ranScript.result));`,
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

  await step("scripts follow host approval without per-app tiers", async () => {
    appsViewOpenedAt = Date.now() - 1000;
    await queryWorker("consent_open_apps", socketB);
    await sleep(300);
    const status = await b.call("macos_consent");
    check(
      "the host owns structured-action approval",
      status.data.approvalAuthority === "harness" &&
        (status.data.settings as { enforced?: boolean })?.enforced === false,
      status.data,
    );
    for (const app of [roles.finance, roles.devtools, scripted]) {
      const result = await b.call("macos_script", {
        app: app.id,
        script: "return 3",
      });
      check(
        app.name + ": no category or tier blocks a script",
        scriptValue(result) === 3,
        result.data.result ?? result.error,
      );
    }
    check(
      "no approval prompt was opened",
      consentPrompts(workerPidB).length === 0,
    );
  });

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
  const seen = await watch.stop();
  records.promptWatch = seen;
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission, security or Gatekeeper window appeared (system agents from ProtectedSystemUI)",
    seen.prompts.length === 0,
    seen.prompts,
  );
  // The final step deliberately opens the test worker's capture-privacy view. It remains
  // transparent and click-through; do not exempt windows belonging to any other process.
  const unexpected = seen.setupWindows.filter(
    (window) =>
      !(
        appsViewOpenedAt &&
        Date.parse(window.at) >= appsViewOpenedAt &&
        window.pid === workerPidB &&
        window.width === 700
      ),
  );
  check(
    "no worker setup window (other than the invisible test Apps view) and no Scripts helper window appeared",
    unexpected.length === 0 &&
      !seen.otherWindows.some(
        (window) =>
          window.bundleId === "dev.novnski.macos-computer-use.scripts",
      ),
    { setup: seen.setupWindows, other: seen.otherWindows },
  );
  if (checks.some((entry) => !entry.ok)) outcome = "failed";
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
