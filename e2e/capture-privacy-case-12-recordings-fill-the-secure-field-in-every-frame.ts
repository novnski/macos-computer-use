import { pathToFileURL } from "node:url";
export async function scenario12(suiteContext: {
  secretBox: typeof import("./capture-privacy.js").secretBox;
  windowBox: typeof import("./capture-privacy.js").windowBox;
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  dir: typeof import("./capture-privacy.js").dir;
  check: typeof import("./capture-privacy.js").check;
  sleep: typeof import("./capture-privacy.js").sleep;
  records: typeof import("./capture-privacy.js").records;
  probe: typeof import("./capture-privacy.js").probe;
  inset: typeof import("./capture-privacy.js").inset;
  toPixels: typeof import("./capture-privacy.js").toPixels;
  fraction: typeof import("./capture-privacy.js").fraction;
}) {
  const {
    call,
    roles,
    dir,
    check,
    sleep,
    records,
    probe,
    inset,
    toPixels,
    fraction,
  } = suiteContext;

  if (!suiteContext.secretBox || !suiteContext.windowBox) return;
  const refused = await call("macos_record", {
    action: "start",
    app: roles.granted.id,
    engine: "recording_output",
    directory: dir,
  });
  check(
    "recording_output is refused (it cannot fill fields)",
    !refused.ok &&
      [
        "recording_redaction_unsupported",
        "recording_engine_unavailable",
      ].includes(refused.error?.code ?? ""),
    refused.error,
  );
  const started = await call("macos_record", {
    action: "start",
    app: roles.granted.id,
    maxDurationMs: 8000,
    directory: dir,
  });
  check(
    "auto recording starts with the asset writer",
    started.ok && started.data.recording?.engine === "asset_writer",
    started.error ?? started.data.recording,
  );
  if (!started.ok) return;
  await sleep(2500);
  const stopped = await call("macos_record", { action: "stop" });
  const recording = stopped.data.recordings?.[0] ?? stopped.data.recording;
  records.recording = recording;
  check(
    "the recording finished with masked frames",
    recording?.state === "completed" &&
      recording?.redaction?.maxRegions >= 1 &&
      recording?.redaction?.maskedFrames >= 1 &&
      recording?.redactions >= 1,
    recording,
  );
  const link = stopped.links[0];
  check(
    "the stop result links the finished file (resource_link, video/mp4)",
    !!link &&
      link.mimeType === "video/mp4" &&
      link.uri === pathToFileURL(recording?.path ?? "/").href,
    { link, path: recording?.path },
  );
  if (recording?.state !== "completed") return;
  const perPoint = recording.pixelWidth / suiteContext.windowBox.width;
  for (const time of [0.3, 1.2, 2.2]) {
    const pixels = await probe(
      recording.path,
      [
        {
          name: "secret",
          ...inset(
            toPixels(suiteContext.secretBox, suiteContext.windowBox, perPoint),
            4,
          ),
        },
      ],
      time,
    );
    check(
      `video frame at ${time} s: secure field filled`,
      fraction(pixels.regions[0], "fill") > 0.95,
      pixels.regions[0],
    );
  }
}
