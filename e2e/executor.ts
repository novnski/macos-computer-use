// Real Executor -> short-lived stdio gateway -> persistent runtimes -> installed
// Chrome extension + native worker. Uses only disposable fixtures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";

const exec = promisify(execFile);
const root = resolve(import.meta.dir, "..");
const directory = resolve(root, `artifacts/executor-${Date.now()}`);
await mkdir(directory, { recursive: true });
const records: unknown[] = [];
const sessions: string[] = [];
let outcome = "failed";
let existingTabsPreserved = false;
const fixtureState = resolve(directory, "native-state.json");
let fixturePid: number | undefined;
await exec("open", [
  "-g",
  "-n",
  resolve(root, "build/macOS Computer Use Fixture.app"),
  "--args",
  fixtureState,
]);
const barriers: import("node:http").ServerResponse[] = [];
const http = createServer((req, res) => {
  if (req.url?.startsWith("/barrier")) {
    barriers.push(res);
    if (barriers.length === 3) for (const item of barriers) item.end("ready");
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><html><head><title>Executor parallel fixture</title><style>body{font:20px system-ui;background:#142034;color:#e5edf8;padding:48px}button,input{font:inherit;padding:12px;margin:12px 0}output{display:block;font-size:36px}</style></head><body><h1>Independent background session</h1><label>Name <input aria-label="Name" autocomplete="off" data-1p-ignore></label><br><button onclick="document.querySelector('output').textContent=++window.count">Increment</button><output>0</output><script>window.count=0</script></body></html>`,
  );
});
await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
const address = http.address();
assert.ok(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}`;
type Content = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
};
const call = async (
  name: string,
  args: Record<string, unknown> = {},
  allowError = false,
) => {
  const started = Date.now();
  const { stdout } = await exec(
    "executor",
    ["call", "desktop_use_mcp", "user", "local", name, JSON.stringify(args)],
    { cwd: root, maxBuffer: 40 * 1024 * 1024, timeout: 65000 },
  );
  const outer = JSON.parse(stdout);
  assert.equal(outer.ok, true, JSON.stringify(outer.error));
  const result = outer.data as {
    content: Content[];
    isError?: boolean;
    structuredContent?: unknown;
  };
  const text = result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  const saved = [];
  for (const item of result.content) {
    if (item.type === "image" && item.data) {
      const path = resolve(
        directory,
        `image-${records.length}-${saved.length}.png`,
      );
      await writeFile(path, Buffer.from(item.data, "base64"));
      saved.push({ type: "image", path, mimeType: item.mimeType });
    } else saved.push(item);
  }
  records.push({
    name,
    args,
    started,
    ended: Date.now(),
    result: { ...result, content: saved },
  });
  if (!allowError) assert.ok(!result.isError, text);
  return { ...result, text };
};
const open = async () => {
  const session = JSON.parse((await call("session_open")).text);
  sessions.push(session.session_id);
  return session.session_id as string;
};
const js = (id: string, code: string) =>
  call("js", { session_id: id, code, timeout_ms: 45000 });
const value = async (id: string, expression: string) => {
  const result = await js(
    id,
    `nodeRepl.write('VALUE:'+JSON.stringify(${expression}));`,
  );
  const line = result.content
    .filter((item) => item.type === "text" && item.text?.startsWith("VALUE:"))
    .at(-1)?.text;
  assert.ok(line, result.text);
  return JSON.parse(line.slice(6));
};
// Read only the selected tab ID, without claiming/observing the user's page.
// The actions under test still travel through Executor; this is independent readback.
const selectedTab = async (browserId: string) => {
  const registry = resolve(
    homedir(),
    "Library/Caches/macos-computer-use/browsers",
  );
  for (const name of await readdir(registry)) {
    if (!name.endsWith(".json")) continue;
    const path = resolve(registry, name);
    const info = await stat(path);
    if (info.uid !== process.getuid?.() || info.mode & 0o077) continue;
    const endpoint = JSON.parse(await readFile(path, "utf8"));
    if (endpoint.id !== browserId) continue;
    return await new Promise<string | null>((done, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/`, {
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "x-macos-computer-use-task": "executor-e2e-selection-read",
        },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Selection read timed out"));
      }, 5000);
      ws.on("open", () =>
        ws.send(
          JSON.stringify({
            id: 1,
            method: "MacOSComputerUse.selectedTab",
            params: {},
          }),
        ),
      );
      ws.on("message", (data) => {
        const result = JSON.parse(data.toString());
        if (result.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        if (result.error) reject(new Error(JSON.stringify(result.error)));
        else
          done(
            result.result?.id === undefined ? null : String(result.result.id),
          );
      });
      ws.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }
  throw new Error("Live browser endpoint not found");
};
// macos_observe's text block is a compact text tree; structuredContent carries the JSON.
const native = async (
  id: string,
  name: string,
  args: Record<string, unknown> = {},
) => {
  const result = await call(name, { ...args, session_id: id });
  const structured = result.structuredContent as { data?: unknown } | undefined;
  return (structured ?? JSON.parse(result.text)).data;
};
try {
  for (let i = 0; i < 50; i++) {
    try {
      fixturePid = JSON.parse(await readFile(fixtureState, "utf8")).pid;
      break;
    } catch {}
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(fixturePid, "background fixture launched");
  const [a, b, c] = await Promise.all([open(), open(), open()]);
  await Promise.all(
    [a, b].map((id) =>
      js(id, 'var browser = await cua.getBrowser({id:"chrome"});'),
    ),
  );
  const beforeTabs = await value(
    b,
    "(await browser.user.openTabs()).map(t=>t.id)",
  );
  const browserId = await value(b, "browser.browserId");
  const selectedBefore = await selectedTab(browserId);
  const permissions = await native(c, "macos_permissions");
  assert.equal(permissions.accessibility, true);
  assert.equal(permissions.screenRecording, true);
  await Promise.all(
    [a, b].map((id, index) =>
      js(
        id,
        `var tab = await cua.createBrowserTab(browser.browserId,${JSON.stringify(`${url}/${index}`)},{visible:false}); var retained = ${JSON.stringify(index ? "B" : "A")};`,
      ),
    ),
  );
  const [idA, idB] = await Promise.all([
    value(a, "tab.id"),
    value(b, "tab.id"),
  ]);
  assert.notEqual(idA, idB);
  const nativeApp = String(fixturePid);
  let observation: { elements: { title?: string }[] } = { elements: [] };
  for (let i = 0; i < 20; i++) {
    observation = await native(c, "macos_observe", { app: nativeApp });
    if (
      observation.elements.some(
        (element: { title?: string }) => element.title === "Increment",
      )
    )
      break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(
    observation.elements.some(
      (element: { title?: string }) => element.title === "Increment",
    ),
    "native fixture AX ready",
  );
  const before = await native(c, "macos_permissions");
  assert.notEqual(
    before.frontmostPid,
    fixturePid,
    "native fixture stays background",
  );
  const browserLane = async (id: string, label: string) => {
    const r = await js(
      id,
      `await fetch(${JSON.stringify(`${url}/barrier`)}); var started = Date.now(); await tab.playwright.getByRole('textbox',{name:'Name'}).fill(${JSON.stringify(label)}); for(var i=0;i<6;i++){await tab.playwright.getByRole('button',{name:'Increment'}).click(); await new Promise(r=>setTimeout(r,120));} nodeRepl.write(JSON.stringify({started,ended:Date.now(),pid:process.pid,retained,count:await tab.playwright.locator('output').textContent(),name:await tab.playwright.getByRole('textbox',{name:'Name'}).inputValue()}));`,
    );
    return JSON.parse(r.text);
  };
  const nativeLane = async () => {
    await fetch(`${url}/barrier`);
    const started = Date.now();
    for (let i = 0; i < 3; i++) {
      const fresh = await native(c, "macos_observe", { app: nativeApp });
      const button = fresh.elements.find(
        (element: { title?: string }) => element.title === "Increment",
      );
      await native(c, "macos_click", {
        observationId: fresh.observationId,
        elementId: button.elementId,
        delivery: "background",
      });
    }
    const fresh = await native(c, "macos_observe", { app: nativeApp });
    const field = fresh.elements.find(
      (element: { role?: string; value?: string }) =>
        element.role === "AXTextField" && element.value === "initial value",
    );
    assert.ok(field, "native text field found");
    await native(c, "macos_set_value", {
      observationId: fresh.observationId,
      elementId: field.elementId,
      text: "Native C",
    });
    const state = JSON.parse(await readFile(fixtureState, "utf8"));
    assert.equal(state.clicks, 3);
    assert.equal(state.text, "Native C");
    assert.equal(state.frontmost, false);
    assert.equal(state.attemptedBeeps, 0);
    return { started, ended: Date.now(), state };
  };
  const [laneA, laneB, laneC] = await Promise.all([
    browserLane(a, "Browser A"),
    browserLane(b, "Browser B"),
    nativeLane(),
  ]);
  assert.equal(laneA.count, "6");
  assert.equal(laneB.count, "6");
  assert.equal(laneA.retained, "A");
  assert.equal(laneB.retained, "B");
  assert.equal(laneA.name, "Browser A");
  assert.equal(laneB.name, "Browser B");
  assert.notEqual(laneA.pid, laneB.pid);
  assert.ok(
    Math.max(laneA.started, laneB.started, laneC.started) <
      Math.min(laneA.ended, laneB.ended, laneC.ended),
    "all three workflows overlapped",
  );
  const after = await native(c, "macos_permissions");
  const pointerChanged =
    JSON.stringify(after.hardwarePointer) !==
    JSON.stringify(before.hardwarePointer);
  const parallelSeconds =
    (Date.now() - Math.min(laneA.started, laneB.started, laneC.started)) / 1000;
  const physicalPointerInput =
    after.secondsSinceUserPointerMove < parallelSeconds;
  records.push({
    parallel: { laneA, laneB, laneC },
    before,
    after,
    selectedBefore,
    pointerChanged,
    physicalPointerInput,
  });
  // This is a live-user test: the user can switch among their own apps. The
  // controlled fixture must remain in the background; report exact equality
  // separately instead of treating legitimate user activity as an agent failure.
  assert.notEqual(
    after.frontmostPid,
    fixturePid,
    "controlled native app stayed background",
  );
  records.push({
    foregroundAppUnchanged: after.frontmostPid === before.frontmostPid,
  });
  // A live-user run permits physical HID motion. Without it, the pointer must
  // remain exact. With it, position preservation is explicitly not comparable.
  if (!physicalPointerInput)
    assert.deepEqual(
      after.hardwarePointer,
      before.hardwarePointer,
      "no unexplained hardware pointer movement",
    );
  assert.equal(
    after.modifierFlags,
    before.modifierFlags,
    "modifiers preserved",
  );
  const selectedAfter = await selectedTab(browserId);
  assert.ok(
    selectedAfter !== idA && selectedAfter !== idB,
    "controlled Chrome tabs stayed background",
  );
  records.push({
    selectedBefore,
    selectedAfter,
    selectedTabUnchanged: selectedAfter === selectedBefore,
  });
  await js(b, "await nodeRepl.emitImage(await tab.screenshot());");
  await call("turn_ended", { session_id: a });
  assert.equal(await value(b, "retained"), "B");
  const remaining = await value(
    b,
    "(await browser.user.openTabs()).map(t=>t.id)",
  );
  assert.ok(!remaining.includes(idA), "ending A closes only A's temporary tab");
  assert.ok(remaining.includes(idB), "B's tab survives A's end");
  await js(
    b,
    "await tab.playwright.getByRole('button',{name:'Increment'}).click();",
  );
  assert.equal(
    await value(b, "await tab.playwright.locator('output').textContent()"),
    "7",
  );
  await call("js_reset", { session_id: a });
  assert.equal(
    await value(b, "retained"),
    "B",
    "reset A leaves B bindings intact",
  );
  await js(b, "await tab.close();");
  const finalTabs = await value(
    b,
    "(await browser.user.openTabs()).map(t=>t.id)",
  );
  existingTabsPreserved = beforeTabs.every((id: string) =>
    finalTabs.includes(id),
  );
  assert.ok(existingTabsPreserved);
  outcome = "passed";
} finally {
  for (const session_id of sessions)
    await call("session_close", { session_id }, true).catch((error) =>
      records.push({ cleanupError: String(error) }),
    );
  if (fixturePid) {
    const identity = await exec("ps", [
      "-p",
      String(fixturePid),
      "-o",
      "command=",
    ]).catch(() => ({ stdout: "" }));
    if (identity.stdout.includes(fixtureState))
      process.kill(fixturePid, "SIGTERM");
  }
  for (const response of barriers)
    if (!response.writableEnded) response.end("stopped");
  http.closeAllConnections();
  http.close();
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify(
      { outcome, fixtureUrl: url, existingTabsPreserved, records },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome,
      records: records.length,
      calls: records.filter((record) =>
        Boolean((record as { name?: string }).name),
      ).length,
      directory,
    }),
  );
}
