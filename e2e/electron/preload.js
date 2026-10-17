const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("fixture", {
  send: (message) => ipcRenderer.send("fixture", message),
  onCommand: (handler) =>
    ipcRenderer.on("command", (_event, command) => handler(command)),
});
