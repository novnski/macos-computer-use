// VM fixture diagnostic: the engine Snapshot reads cached consent evidence without refreshing
// the protected-UI probe, writing a pending marker, or starting ScreenCaptureKit.
import { randomUUID } from "node:crypto";
import { engine } from "./rust-startup-install-wire.js";

type Snapshot = {
  permissions?: {
    accessibility?: boolean;
    screenRecording?: boolean;
    screenCapture?: unknown;
  };
};

export type PassiveCaptureStatus = {
  accessibility: boolean | null;
  screenRecording: boolean | null;
  screenCapture: unknown;
};

export async function passiveCaptureSnapshot(
  socket: string,
): Promise<PassiveCaptureStatus | null> {
  const session = `capture-snapshot-${randomUUID()}`;
  let connected = false;
  try {
    const opened = await engine(
      socket,
      { method: "session_connected" },
      session,
    );
    if (!opened.ok) return null;
    connected = true;
    const reply = await engine<Snapshot>(
      socket,
      { method: "snapshot" },
      session,
    );
    const permissions = reply.data?.data?.permissions;
    if (!reply.ok || !permissions) return null;
    return {
      accessibility: permissions.accessibility ?? null,
      screenRecording: permissions.screenRecording ?? null,
      screenCapture: permissions.screenCapture ?? null,
    };
  } catch {
    return null;
  } finally {
    if (connected) {
      await engine(socket, { method: "session_disconnected" }, session).catch(
        () => {},
      );
    }
  }
}
