// A bounded independent observer around one existing native-fixture scenario.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { eventually } from "./agent-desk-support.js";

export async function withGeometryWatcher(
  executable: string,
  artifact: string,
  run: () => Promise<void>,
) {
  const output = resolve(artifact, "geometry-watch.jsonl");
  const stop = resolve(artifact, "geometry-watch.stop");
  const child = spawn(executable, ["--watch-geometry", output, stop], {
    stdio: "ignore",
  });
  let spawnError: Error | undefined;
  child.once("error", (error) => {
    spawnError = error;
  });
  const closed = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );
  const failures: unknown[] = [];
  try {
    const ready = await eventually(
      () => readFile(output, "utf8").catch(() => ""),
      (text) =>
        text.split("\n").some((line) => {
          try {
            return JSON.parse(line).event === "ready";
          } catch {
            return false;
          }
        }),
      2000,
    );
    assert(
      ready.ok,
      spawnError?.message ?? "geometry watcher did not become ready",
    );
    await run();
  } catch (error) {
    failures.push(error);
  }
  try {
    await writeFile(stop, "stop\n");
    let exited = await Promise.race([closed, sleep(2000).then(() => null)]);
    if (!exited) {
      child.kill("SIGTERM");
      exited = await Promise.race([closed, sleep(1000).then(() => null)]);
    }
    assert(
      exited?.code === 0,
      `geometry watcher failed: ${JSON.stringify(exited)}`,
    );
    const records = (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const last = records.at(-1);
    assert(
      last?.event === "finished" &&
        last.stopped === true &&
        last.limited === false,
      "geometry watcher ended without a complete stop receipt",
    );
    assert(
      records.every(
        (record) =>
          (record.droppedEvents ?? 0) === 0 &&
          record.geometry?.displayListStatus === 0 &&
          record.geometry?.windowListAvailable === true,
      ),
      "geometry watcher lost callbacks or could not read display inventory",
    );
  } catch (error) {
    child.kill("SIGTERM");
    await Promise.race([closed, sleep(1000)]);
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "scenario and geometry watcher failed");
}
