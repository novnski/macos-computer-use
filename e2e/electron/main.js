// Electron fixture for docs/features/marks.md. Launched with `open -g -n <app> --args <state.json>`:
// the window is created hidden and shown with showInactive(), so the app never takes the focus.
// Commands arrive in <state.json>.cmd; state (pid, clicks, field value, canvas hits, bounds) is JSON.
const { app, BrowserWindow, ipcMain, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const statePath = process.argv.find((arg) => arg.endsWith(".json"));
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

app.whenReady().then(() => {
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
    x: display.workArea.x + 90,
    y: display.workArea.y + 90,
    width: 900,
    height: 620,
    show: false,
    title: "Marks Electron Fixture",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
    },
  });
  window.loadFile(path.join(__dirname, "index.html"));
  window.once("ready-to-show", () => {
    window.showInactive();
    state.ready = true;
    write();
  });
  ipcMain.on("fixture", (_event, message) => {
    if (message.type === "click") state.clicks.push(message.target);
    if (message.type === "counter") state.counter = message.value;
    if (message.type === "value") state.value = message.value;
    if (message.type === "canvas") state.canvasClicks.push(message.target);
    if (message.type === "fake") state.fakeClicks.push(message.target);
    if (message.type === "fakeVisible") state.fakeVisible = message.value;
    if (message.type === "visibility") state.visibility = message.value;
    if (message.type === "layout") {
      const content = window.getContentBounds();
      state.canvasControls = message.controls.map((control) => ({
        key: control.key,
        text: control.text,
        rect: {
          x: content.x + control.x,
          y: content.y + control.y,
          width: control.width,
          height: control.height,
        },
      }));
    }
    write();
  });
  setInterval(() => {
    if (statePath) {
      try {
        const command = fs.readFileSync(`${statePath}.cmd`, "utf8").trim();
        fs.rmSync(`${statePath}.cmd`, { force: true });
        if (command) {
          state.events.push(command);
          window.webContents.send("command", command);
        }
      } catch {}
    }
    state.window = window.getBounds();
    state.content = window.getContentBounds();
    state.focused = window.isFocused();
    write();
  }, 100);
});
app.on("window-all-closed", () => app.quit());
