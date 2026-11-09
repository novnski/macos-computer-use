// Existing lease-video media checks extracted without changing their oracle.
import { existsSync } from "node:fs";

export type Recording = {
  recordingId: string;
  state: string;
  path: string;
  finalPath: string;
  stopReason?: string;
  engine: string;
  bytes: number;
  error?: unknown;
};

export function recordingFileVerifier(
  check: typeof import("./lease-video.js").check,
  probe: typeof import("./lease-video.js").probe,
) {
  return (
    label: string,
    recording: Recording | undefined,
    seconds: [number, number],
  ) => {
    // Rust recording states: starting, recording, finishing, completed, cancelled, failed.
    const finished = recording?.state === "completed";
    const file = recording?.path ?? "";
    const media = finished && existsSync(file) ? probe(file) : undefined;
    check(
      `${label}: finished as .mp4 without a partial file`,
      finished &&
        file.endsWith(".mp4") &&
        !file.endsWith(".partial.mp4") &&
        !existsSync(file.replace(/\.mp4$/, ".partial.mp4")),
      recording,
    );
    check(
      `${label}: playable mp4 with the expected duration`,
      Boolean(
        media?.playable &&
          media.readerStatus === "completed" &&
          media.durationSeconds >= seconds[0] &&
          media.durationSeconds <= seconds[1],
      ),
      media,
    );
    return media;
  };
}
