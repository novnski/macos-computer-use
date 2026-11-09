// Electron fixture for docs/features/marks.md. Launched with
// `open -g -n <app> --args <state.json> --use-mock-keychain --password-store=basic [--above=<windowId>]`.
// The window never takes the focus and is never shown in front of the user's frontmost app: it is
// ordered in invisible and click-through (showInactive, then just above <windowId> or to the back),
// and becomes visible only on the suite's "reveal" command, after the suite checked the window
// order. "back" sends it to the back, "quit" quits; it also quits after 15 minutes.
// Commands arrive in <state.json>.cmd; state (pid, clicks, field value, canvas hits, bounds) is JSON.
const { app, BrowserWindow, ipcMain, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const statePath = process.argv.find((arg) => arg.endsWith(".json"));
const above = process.argv.find((arg) => arg.startsWith("--above="))?.slice(8);
// --at=x,y: a screen area the suite found free of the user's frontmost app's windows.
const at = process.argv
  .find((arg) => arg.startsWith("--at="))
  ?.slice(5)
  .split(",")
  .map(Number);
// No keychain prompt and no files in the user's Application Support: e2e/marks.ts also passes
// --use-mock-keychain --password-store=basic on the command line. safeStorage is never used.
app.commandLine.appendSwitch("use-mock-keychain");
app.commandLine.appendSwitch("password-store", "basic");
if (statePath)
  app.setPath(
    "userData",
    path.join(path.dirname(statePath), "electron-user-data"),
  );

const state = {
  pid: process.pid,
  ready: false,
  counter: 0,
  value: "",
  clicks: [],
  canvasClicks: [],
  fakeClicks: [],
  fakeVisible: false,
  focused: false,
  becameActive: false,
  visibility: "unknown",
  events: [],
};
let previous = "";
function write() {
  if (!statePath) return;
  const text = JSON.stringify(state);
  if (text === previous) return;
  previous = text;
  fs.writeFileSync(`${statePath}.tmp`, text);
  fs.renameSync(`${statePath}.tmp`, statePath);
}

// It must never take the user's focus. If macOS activates it anyway, record that (the suite stops)
// and hide it at once, which hands the focus back to the app the user was in.
app.on("did-become-active", () => {
  state.becameActive = true;
  write();
  app.hide();
});
app.whenReady().then(() => {
  app.dock?.hide();
  const cursor = screen.getCursorScreenPoint();
  const displays = screen.getAllDisplays();
  const inside = (point, bounds) =>
    point.x >= bounds.x &&
    point.x < bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y < bounds.y + bounds.height;
  const display =
    displays.length > 1
      ? (displays.find((item) => !inside(cursor, item.bounds)) ?? displays[0])
      : displays[0];
  const window = new BrowserWindow({
    x: at ? at[0] : display.workArea.x + 90,
    y: at ? at[1] : display.workArea.y + 90,
    width: 900,
    height: 620,
    show: false,
    // This explicitly non-activating fixture must accept input while inactive.
    acceptFirstMouse: true,
    opacity: 0,
    title: "Marks Electron Fixture",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
    },
  });
  let canvasLayout = [];
  function publish() {
    state.window = window.getBounds();
    state.content = window.getContentBounds();
    state.focused = window.isFocused();
    // The renderer reports content-local geometry. Reproject it after native window moves,
    // which do not trigger the renderer's resize or layout handlers.
    state.canvasControls = canvasLayout.map((control) => ({
      key: control.key,
      text: control.text,
      rect: {
        x: state.content.x + control.x,
        y: state.content.y + control.y,
        width: control.width,
        height: control.height,
      },
    }));
    write();
  }
  window.loadFile(path.join(__dirname, "index.html"));
  window.once("ready-to-show", () => {
    window.setIgnoreMouseEvents(true);
    window.showInactive();
    if (above) window.moveAbove(`window:${above}:0`);
    else window.blur();
    state.ready = true;
    state.revealed = false;
    publish();
  });
  setTimeout(() => app.quit(), 15 * 60 * 1000);
  ipcMain.on("fixture", (_event, message) => {
    if (message.type === "inputReceipt") {
      state.inputReceipts ??= [];
      state.inputReceipts.push(message);
      state.inputReceipts = state.inputReceipts.slice(-100);
    }
    if (message.type === "click") state.clicks.push(message.target);
    if (message.type === "counter") state.counter = message.value;
    if (message.type === "value") state.value = message.value;
    if (message.type === "canvas") state.canvasClicks.push(message.target);
    if (message.type === "fake") state.fakeClicks.push(message.target);
    if (message.type === "fakeVisible") state.fakeVisible = message.value;
    if (message.type === "visibility") state.visibility = message.value;
    if (message.type === "layout") canvasLayout = message.controls;
    publish();
  });
  setInterval(() => {
    if (statePath) {
      try {
        const command = fs.readFileSync(`${statePath}.cmd`, "utf8").trim();
        fs.rmSync(`${statePath}.cmd`, { force: true });
        if (command === "reveal") {
          window.setOpacity(1);
          window.setIgnoreMouseEvents(false);
          state.revealed = true;
        } else if (command === "back") window.blur();
        else if (command === "quit") app.quit();
        if (command) {
          state.events.push(command);
          window.webContents.send("command", command);
        }
      } catch {}
    }
    publish();
  }, 100);
});
app.on("window-all-closed", () => app.quit());
