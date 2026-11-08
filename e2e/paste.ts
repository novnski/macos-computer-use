// Repeat: bun run build && bun e2e/paste.ts. Foreground fixture: keep input/clipboard quiet.
// Runs real AppKit paste and kills only its isolated daemon for crash recovery evidence.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { foregroundSkipReason, foregroundTests } from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker, waitForConsentSettled } from "./test-worker.js";

const root = resolve(import.meta.dir, "..");
const dir = resolve(root, `artifacts/paste-${Date.now()}`);
const fixtureApp = resolve(root, "build/macOS Computer Use Fixture.app");
await mkdir(dir, { recursive: true });
if (!foregroundTests) {
  // Every step pastes into the frontmost fixture, which would take the user's focus.
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ outcome: "skipped", reason: foregroundSkipReason }),
  );
  console.log(`paste E2E ${foregroundSkipReason}`);
  process.exit(0);
}
for (const [name, args] of [
  [
    "probe",
    ["clang", "-c", "e2e/AlertProbe.c", "-o", resolve(dir, "AlertProbe.o")],
  ],
  [
    "fixture",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "e2e/Fixture.swift",
      resolve(dir, "AlertProbe.o"),
      "-o",
      resolve(fixtureApp, "Contents/MacOS/macos-computer-use-fixture"),
    ],
  ],
] as const) {
  const result = spawnSync("xcrun", args, { cwd: root, encoding: "utf8" });
  await writeFile(
    resolve(dir, `compile-${name}.log`),
    result.stdout + result.stderr,
  );
  assert.equal(result.status, 0, `Compile ${name}; see ${dir}`);
}
// The Rust worker defaults to foreground mode Never. Every step activates and pastes into this
// suite's own fixture, so its isolated daemon gets a private Always policy, as the runner gives
// native-actions. The user's policy file is never read or changed.
const foregroundPolicy = resolve(dir, "foreground-policy.json");
await writeFile(
  foregroundPolicy,
  `${JSON.stringify({ mode: "always", idleSeconds: 30 })}\n`,
  { mode: 0o600 },
);
process.env.MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE ??= foregroundPolicy;
process.env.MACOS_COMPUTER_USE_APP_PATH = await stageTestWorker(root);
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const { NativeWorker, NativeError, queryWorker, bundleBuildId } = await import(
  "../src/native.js"
);
let worker = new NativeWorker();
const statePath = resolve(dir, "fixture.json");
type State = {
  pid: number;
  pasteMode: string;
  pasteCalls: number;
  richText: string;
  richHasBold: boolean;
  frontmost: boolean;
};
const state = async (): Promise<State> =>
  JSON.parse(await readFile(statePath, "utf8"));
const records: Record<string, unknown>[] = [];
const record = (step: string, value?: unknown) => records.push({ step, value });
async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  timeout = 5000,
) {
  const end = Date.now() + timeout;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(
      Date.now() < end,
      "Timed out waiting for fixture or clipboard readback",
    );
    await Bun.sleep(30);
  }
}
async function clipboard(
  operation: string,
  data: Record<string, unknown> = {},
) {
  const child = Bun.spawn([resolve(root, "dist/clipboard-bridge")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(JSON.stringify({ operation, ...data }));
  child.stdin.end();
  const result = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert.equal(
    result.ok,
    true,
    `${operation}: ${result.error ?? "unknown error"}`,
  );
  return result.result;
}
const original = await clipboard("read"); // In memory only. Never include contents in evidence.
const owned = {
  items: [
    {
      entries: [
        {
          mimeType: "text/plain",
          text: "macOS Computer Use paste E2E original",
        },
        {
          mimeType: "application/x-macos-computer-use-e2e",
          base64: "AAEC/4A=",
        },
      ],
    },
    { entries: [{ mimeType: "text/plain", text: "second clipboard item" }] },
  ],
};
async function resetClipboard() {
  await clipboard("write", owned);
}
async function unchanged() {
  assert.deepEqual(await clipboard("read"), owned);
}
async function mode(value: string) {
  await writeFile(`${statePath}.cmd`, `focusrich\npastemode ${value}`);
  await until(state, (row) => row.pasteMode === value);
  await Bun.sleep(100);
}
async function paste(text: string, format = "md") {
  const observation = await worker.request("observe", { app: String(pid) });
  return worker.request("act", {
    observationId: observation.observationId,
    operation: "paste",
    text,
    format,
  });
}
async function refuses(promise: Promise<unknown>, expected: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof NativeError);
    assert.equal(error.code, expected);
    record(expected, error.message);
    return true;
  });
}
function children(parent: number) {
  return execFileSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (row) =>
        row &&
        Number(row[2]) === parent &&
        // The Rust worker's clipboard owner (the legacy Swift flag was --clipboard-lease).
        row[3]?.includes("--pasteboard-lease-child"),
    )
    .map((row) => Number(row?.[1]));
}
let pid = 0;
let passed = false;
let frontmost = 0;
const leasePids = new Set<number>();
try {
  const permissions = await worker.request("permissions");
  frontmost = Number(permissions.frontmostPid);
  record("signed worker", {
    pid: permissions.pid,
    build: await bundleBuildId(process.env.MACOS_COMPUTER_USE_APP_PATH),
  });
  execFileSync("open", ["-g", "-n", fixtureApp, "--args", statePath]);
  pid = (
    await until(
      () => state().catch(() => ({ pid: 0 }) as State),
      (row) => row.pid > 0,
    )
  ).pid;
  await worker.request("observe", { app: String(pid) });
  await worker.request("activate_app", { app: String(pid) });
  await until(state, (row) => row.frontmost);
  await resetClipboard();
  await mode("normal");
  const normal = await paste("**Lease bold** normal");
  await until(
    state,
    (row) => row.richText.includes("Lease bold") && row.richHasBold,
  );
  assert.ok(
    (normal.paste as { providedTypes: string[] }).providedTypes.includes(
      "public.rtf",
    ),
  );
  assert.equal(
    (normal.paste as { clipboardRestoration: string }).clipboardRestoration,
    "restored",
  );
  await unchanged();
  record(
    "Markdown consumed with bold; every original item and type restored",
    normal.paste,
  );

  await mode("delayed");
  const start = Date.now();
  const delayed = await paste("<b>Delayed HTML</b>", "html");
  assert.ok(Date.now() - start >= 600);
  await until(
    state,
    (row) => row.richText.includes("Delayed HTML") && row.richHasBold,
  );
  assert.ok(
    (delayed.paste as { providedTypes: string[] }).providedTypes.includes(
      "public.html",
    ),
  );
  await unchanged();
  record(
    "Delayed HTML paste waited for consumption and UI quiet",
    delayed.paste,
  );

  await mode("ignore");
  const beforeIgnore = await state();
  const ignored = paste("**Watcher is not the editor**").then(
    (value) => value,
    (error: unknown) => error,
  );
  await until(
    () => clipboard("readText"),
    (row) => row.text === "Watcher is not the editor",
  );
  const ignoredError = await ignored;
  assert.ok(ignoredError instanceof NativeError);
  assert.equal(ignoredError.code, "paste_not_confirmed");
  await unchanged();
  const afterIgnore = await state();
  assert.equal(afterIgnore.richText, beforeIgnore.richText);
  assert.equal(afterIgnore.pasteCalls, beforeIgnore.pasteCalls + 1);
  record(
    "Watcher consumption alone refused; one shortcut, no replay",
    ignoredError.code,
  );

  await mode("drip");
  await refuses(
    paste("**Continually changing editor**"),
    "paste_ui_not_settled",
  );
  await unchanged();
  await Bun.sleep(1800); // the drip runs 6.4 s, past the refusal at 5 s
  record("Changing UI refused within deadline and clipboard restored");

  await mode("ignore");
  const replacement = paste("**Replaced clipboard**").then(
    (value) => value,
    (error: unknown) => error,
  );
  await until(
    () => clipboard("readText"),
    (row) => row.text === "Replaced clipboard",
  );
  await clipboard("writeText", { text: "E2E concurrent clipboard owner" });
  const replacementError = await replacement;
  assert.ok(replacementError instanceof NativeError);
  assert.equal(replacementError.code, "paste_clipboard_lost");
  assert.equal(
    (await clipboard("readText")).text,
    "E2E concurrent clipboard owner",
  );
  record("Concurrent replacement preserved", replacementError.code);

  await resetClipboard();
  const disconnect = paste("**Disconnect cleanup**").then(
    (value) => value,
    (error: unknown) => error,
  );
  await until(
    () => clipboard("readText"),
    (row) => row.text === "Disconnect cleanup",
  );
  worker.close();
  await disconnect;
  await until(
    () => clipboard("read").catch(() => undefined),
    (row) => JSON.stringify(row) === JSON.stringify(owned),
  );
  record("Client disconnect restored all formats");
  worker = new NativeWorker();
  await Bun.sleep(200);
  const daemon = await worker.request("permissions");
  const daemonPid = Number(daemon.pid);
  const crashed = paste("**Parent crash cleanup**").then(
    (value) => value,
    (error: unknown) => error,
  );
  await until(
    () => clipboard("readText"),
    (row) => row.text === "Parent crash cleanup",
  );
  for (const child of children(daemonPid)) leasePids.add(child);
  assert.equal(leasePids.size, 1);
  const command = execFileSync(
    "ps",
    ["-p", String(daemonPid), "-o", "command="],
    { encoding: "utf8" },
  );
  // Only ever kill this run's isolated daemon. The Rust `mcu worker-daemon SOCKET` keeps the
  // private socket on `mcu-server --daemon SOCKET`; the PID that owns the engine and its lease
  // child is the staged test worker app, which never takes the socket argument.
  const socketPath = process.env.MACOS_COMPUTER_USE_SOCKET_PATH ?? "";
  assert.ok(
    socketPath &&
      execFileSync("ps", ["-axo", "command="], { encoding: "utf8" })
        .split("\n")
        .some((line) => line.includes("--daemon") && line.includes(socketPath)),
    "the isolated daemon serves this run's private socket",
  );
  assert.ok(command.includes(process.env.MACOS_COMPUTER_USE_APP_PATH));
  // A pending Screen Recording confirmation would lose the user's answer if its asker died.
  const consent = await waitForConsentSettled(() => queryWorker("permissions"));
  assert.equal(
    consent.pending,
    false,
    "Screen Recording confirmation still pending",
  );
  process.kill(daemonPid, "SIGKILL");
  await crashed;
  await until(
    () => clipboard("read").catch(() => undefined),
    (row) => JSON.stringify(row) === JSON.stringify(owned),
  );
  await until(
    async () =>
      [...leasePids].every((value) => {
        try {
          process.kill(value, 0);
          return false;
        } catch {
          return true;
        }
      }),
    Boolean,
  );
  record(
    "Isolated daemon SIGKILL restored all clipboard formats; owner exited",
    { daemon: daemonPid, owners: [...leasePids] },
  );
  worker.close();
  worker = new NativeWorker();
  await mode("normal");
  await paste("**Recovered once**");
  await until(state, (row) => row.richText.includes("Recovered once"));
  await unchanged();
  assert.equal((await worker.request("permissions")).modifierFlags, 0);
  record(
    "Fresh daemon resumes through a new observation without latched modifiers",
  );
  passed = true;
} finally {
  await worker.request("turn_ended").catch(() => {});
  if (frontmost && pid) {
    const now = await worker
      .request("permissions")
      .catch(() => ({ frontmostPid: 0 }));
    if (now.frontmostPid === pid)
      await worker
        .request("activate_app", { app: String(frontmost) })
        .catch(() => {});
  }
  if (pid) {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
    if (command.includes(fixtureApp) && command.includes(dir))
      process.kill(pid, "SIGTERM");
  }
  await clipboard("write", original);
  worker.close();
  await queryWorker("shutdown_if_idle").catch(() => {});
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify({ passed, records }, null, 2),
  );
  console.log(
    JSON.stringify({ passed, artifact: resolve(dir, "result.json") }),
  );
}
