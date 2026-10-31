// One held-input ledger per background host; disconnect and Stop release it explicitly.
import { routingCommand } from "./transfers";
export function createInputTracker(
  assertClientActive: (clientId: string) => void,
) {
  type HeldInput = {
    debuggee: chrome.debugger.Debuggee & { sessionId?: string };
    method: string;
    params: Record<string, unknown>;
  };
  const heldInputs = new Map<string, Map<string, HeldInput>>();
  const pendingDowns = new Map<string, Map<string, number>>();
  const inputKey = (
    debuggee: HeldInput["debuggee"],
    method: string,
    params: Record<string, unknown>,
  ) =>
    `${debuggee.tabId}:${debuggee.sessionId ?? ""}:${method === "Input.dispatchKeyEvent" ? `key:${params.code ?? params.windowsVirtualKeyCode ?? params.nativeVirtualKeyCode ?? params.key}` : `mouse:${params.button}`}`;

  async function sendTrackedCommand(
    clientId: string,
    debuggee: HeldInput["debuggee"],
    method: string,
    params: Record<string, unknown>,
  ) {
    assertClientActive(clientId);
    const releasing =
      params.type === "keyUp" || params.type === "mouseReleased";
    const down =
        ["rawKeyDown", "keyDown", "mousePressed"].includes(
          String(params.type),
        ) &&
        ["Input.dispatchKeyEvent", "Input.dispatchMouseEvent"].includes(method),
      key = inputKey(debuggee, method, params);
    if (down) {
      const pending = pendingDowns.get(clientId) ?? new Map<string, number>();
      pending.set(key, (pending.get(key) ?? 0) + 1);
      pendingDowns.set(clientId, pending);
    }
    if (!releasing) rememberInput(clientId, debuggee, method, params);
    try {
      const result = await routingCommand(debuggee, clientId, method, () =>
        chrome.debugger.sendCommand(debuggee, method, params),
      );
      if (releasing && !pendingDowns.get(clientId)?.get(key))
        rememberInput(clientId, debuggee, method, params);
      return result;
    } finally {
      if (down) {
        const pending = pendingDowns.get(clientId),
          remaining = (pending?.get(key) ?? 1) - 1;
        if (remaining > 0) pending?.set(key, remaining);
        else pending?.delete(key);
        if (!pending?.size) pendingDowns.delete(clientId);
      }
    }
  }

  async function releaseHeldInput(clientId: string) {
    if ((pendingDowns.get(clientId)?.size ?? 0) > 0)
      throw new Error("input_cleanup_not_quiescent");
    const held = heldInputs.get(clientId);
    heldInputs.delete(clientId);
    if (!held) return;
    for (const entry of [...held.values()].reverse()) {
      if (entry.method === "Input.dispatchMouseEvent")
        await chrome.debugger
          .sendCommand(entry.debuggee, "Input.cancelDragging")
          .catch(() => {});
      await chrome.debugger
        .sendCommand(entry.debuggee, entry.method, entry.params)
        .catch(() => {});
    }
  }

  function rememberInput(
    clientId: string,
    debuggee: HeldInput["debuggee"],
    method: string | undefined,
    params: Record<string, unknown>,
  ) {
    if (
      method !== "Input.dispatchKeyEvent" &&
      method !== "Input.dispatchMouseEvent"
    )
      return;
    const held = heldInputs.get(clientId) ?? new Map<string, HeldInput>();
    heldInputs.set(clientId, held);
    const prefix = `${debuggee.tabId}:${debuggee.sessionId ?? ""}:`;
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
      for (const [key, input] of held)
        if (key.startsWith(`${prefix}mouse:`))
          Object.assign(input.params, { x: params.x, y: params.y });
      return;
    }
    const keyboard = method === "Input.dispatchKeyEvent";
    const key =
      prefix +
      (keyboard
        ? `key:${params.code ?? params.windowsVirtualKeyCode ?? params.nativeVirtualKeyCode ?? params.key}`
        : `mouse:${params.button}`);
    if (params.type === "keyUp" || params.type === "mouseReleased") {
      held.delete(key);
      return;
    }
    if (
      !["rawKeyDown", "keyDown", "mousePressed"].includes(String(params.type))
    )
      return;
    held.set(key, {
      debuggee,
      method,
      params: keyboard
        ? {
            ...params,
            type: "keyUp",
            modifiers: 0,
            text: undefined,
            unmodifiedText: undefined,
            autoRepeat: false,
          }
        : { ...params, type: "mouseReleased", buttons: 0, modifiers: 0 },
    });
  }
  return { sendTrackedCommand, releaseHeldInput };
}
