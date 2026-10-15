function required<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}
const connectionStatus = required<HTMLElement>("#status");
const detail = required<HTMLElement>("#detail");
const retry = required<HTMLButtonElement>("#retry");
async function refresh() {
  try {
    const state = await chrome.runtime.sendMessage({ type: "setup-status" });
    connectionStatus.textContent = state.connected
      ? "Connected to your Mac"
      : "Desktop helper unavailable";
    connectionStatus.dataset.state = state.connected ? "ok" : "error";
    detail.textContent = state.connected
      ? "Chrome is ready for computer use. You can close this page."
      : (state.error ??
        "Open Desktop Use Worker and complete Chrome setup, then retry.");
  } catch {
    connectionStatus.textContent = "Extension restarted";
    connectionStatus.dataset.state = "error";
    detail.textContent = "Reopen this page to reconnect.";
  }
}
retry.addEventListener("click", async () => {
  retry.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: "setup-reconnect" });
    await refresh();
  } finally {
    retry.disabled = false;
  }
});
chrome.storage.onChanged.addListener(() => void refresh());
void refresh();

export {};
