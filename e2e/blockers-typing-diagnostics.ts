import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

type TypeTextStageRecord = {
  event: string;
  pid: number;
  fields?: Record<string, unknown>;
};

async function readTypeTextStageRecords(
  typeTextDiagnosticDir: string,
): Promise<TypeTextStageRecord[]> {
  const files = (await readdir(typeTextDiagnosticDir))
    .filter((name) =>
      /^stages\.jsonl(?:\.type-text-e2e\.\d+\.jsonl)?$/.test(name),
    )
    .slice(0, 8);
  const records: TypeTextStageRecord[] = [];
  for (const name of files) {
    const path = resolve(typeTextDiagnosticDir, name);
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size > 256 * 1024) continue;
    const content = await readFile(path, "utf8");
    for (const line of content
      .slice(0, content.lastIndexOf("\n"))
      .split("\n")) {
      if (!line) continue;
      const event = JSON.parse(line) as TypeTextStageRecord;
      if (
        ["type_text_prewrite_ready", "type_text_prewrite"].includes(event.event)
      ) {
        records.push({
          event: event.event,
          pid: event.pid,
          fields: event.fields,
        });
      }
    }
  }
  return records.slice(0, 129);
}

export async function verifyTypeTextStageDiagnostics(context: {
  typeTextDiagnosticDir: string;
  call: typeof import("./blockers.js").call;
  settingsLike: typeof import("./blockers.js").settingsLike;
  until: typeof import("./blockers.js").until;
  check: typeof import("./blockers.js").check;
}): Promise<number> {
  const { typeTextDiagnosticDir, call, settingsLike, until, check } = context;
  const diagnosticPermissions = await call(
    "macos_permissions",
    {},
    settingsLike,
  );
  const typeTextDiagnosticPid = Number(diagnosticPermissions.data?.pid);
  if (
    diagnosticPermissions.data?.testMode !== true ||
    !(typeTextDiagnosticPid > 0)
  ) {
    throw new Error(
      "typed-text diagnostic owner is not the private test engine",
    );
  }
  const diagnosticReady = await until(
    () => readTypeTextStageRecords(typeTextDiagnosticDir),
    (records) =>
      records.some(
        (event) =>
          event.event === "type_text_prewrite_ready" &&
          event.pid === typeTextDiagnosticPid,
      ),
    "typed-text diagnostic receipt from the actual private engine",
    5000,
  );
  check(
    "typed-text stage diagnostics reached the private app-owned engine",
    typeTextDiagnosticPid > 0 &&
      diagnosticReady.some((event) => event.pid === typeTextDiagnosticPid),
    { pid: typeTextDiagnosticPid },
  );
  return typeTextDiagnosticPid;
}

export async function recordTypeTextStageDiagnostics(context: {
  typeTextDiagnosticDir: string;
  pid: number;
  steps: Record<string, unknown>[];
  sleep: typeof import("./blockers.js").sleep;
}): Promise<void> {
  const { typeTextDiagnosticDir, pid, steps, sleep } = context;
  await sleep(200); // The bounded telemetry writer flushes its file every 100 ms.
  const stageRecords = (
    await readTypeTextStageRecords(typeTextDiagnosticDir).catch(() => [])
  ).filter((event) => event.pid === pid);
  steps.push({ name: "type_text_prewrite_diagnostics", records: stageRecords });
  for (const event of stageRecords)
    console.error(`TYPE_TEXT_STAGE ${JSON.stringify(event)}`);
}
