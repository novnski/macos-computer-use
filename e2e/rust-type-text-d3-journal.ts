import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { eventually, requireTrue } from "./rust-type-text-d2-core.js";
import {
  type DomainState,
  journalPrior,
  keys,
} from "./rust-type-text-d3-preferences.js";

type Config = {
  directory: string;
  bundleId: string;
  privateDirectory: string;
  submitted: string[];
  falseHex: () => string;
};
export function journals(h: Config) {
  const copies: string[] = [];
  const files = async () => {
    if (!existsSync(h.directory)) return [] as string[];
    return (await readdir(h.directory))
      .filter(
        (name) => name.startsWith(h.bundleId + "-") && name.endsWith(".json"),
      )
      .map((name) => resolve(h.directory, name));
  };
  const one = async (expected?: DomainState) => {
    const paths = await eventually(
      files,
      (rows) => rows.length === 1,
      "D3 journal was not present",
    );
    const path = paths[0];
    requireTrue(
      ((await stat(path)).mode & 0o777) === 0o600,
      "D3 journal mode is not 0600",
    );
    requireTrue(
      ((await stat(h.directory)).mode & 0o777) === 0o700,
      "D3 journal directory mode is not 0700",
    );
    const raw = await readFile(path, "utf8");
    const data = JSON.parse(raw) as Record<string, unknown>;
    const allowedFields = new Set([
      "version",
      "domain",
      "ownerPid",
      "ownerStart",
      "workerPid",
      "workerStart",
      "created",
      "deadline",
      "priors",
      "written",
    ]);
    requireTrue(
      Object.keys(data).every((key) => allowedFields.has(key)),
      "D3 journal contains an unexpected field",
    );
    requireTrue(
      data.domain === h.bundleId && data.version === 1,
      "D3 journal domain/version mismatch",
    );
    const ownerCommand = execFileSync(
      "ps",
      ["-p", String(data.ownerPid), "-o", "command="],
      { encoding: "utf8" },
    );
    requireTrue(
      ownerCommand.includes("mcu-substitution-guard"),
      "D3 journal owner is not the independent sibling",
    );
    requireTrue(
      Number.isInteger(data.ownerPid) && Number(data.ownerPid) > 0,
      "D3 journal has no owner PID",
    );
    requireTrue(
      typeof data.ownerStart === "number" && data.ownerStart > 0,
      "D3 journal has no owner start time",
    );
    requireTrue(
      Number.isInteger(data.workerPid) && Number(data.workerPid) > 0,
      "D3 journal has no worker PID",
    );
    requireTrue(
      typeof data.workerStart === "number" && data.workerStart > 0,
      "D3 journal has no worker start time",
    );
    requireTrue(
      typeof data.deadline === "number" && data.deadline > Date.now(),
      "D3 journal has no live deadline",
    );
    requireTrue(
      Array.isArray(data.written),
      "D3 journal has no written-key list",
    );
    requireTrue(
      data.priors !== null && typeof data.priors === "object",
      "D3 journal has no original snapshot",
    );
    if (expected) {
      const written = data.written as string[];
      const priors = data.priors as Record<string, unknown>;
      const expectedWritten = keys.filter(
        (key) => expected[key] !== h.falseHex(),
      );
      requireTrue(
        isDeepStrictEqual([...written].sort(), [...expectedWritten].sort()),
        "D3 journal did not list exactly the changed keys",
      );
      requireTrue(
        isDeepStrictEqual(
          Object.keys(priors).sort(),
          [...expectedWritten].sort(),
        ),
        "D3 journal did not snapshot exactly the changed keys",
      );
      for (const key of expectedWritten)
        requireTrue(
          journalPrior(priors[key]) === expected[key],
          "D3 journal prior value/existence mismatch for " + key,
        );
    }
    for (const text of h.submitted)
      requireTrue(
        !raw.includes(text) && !ownerCommand.includes(text),
        "submitted text leaked to substitution journal",
      );
    copies.push(raw);
    await writeFile(
      resolve(h.privateDirectory, "journal-" + copies.length + ".json"),
      raw,
      { mode: 0o600 },
    );
    return { path, raw, data, ownerPid: Number(data.ownerPid) };
  };
  const none = () =>
    eventually(files, (rows) => rows.length === 0, "D3 journal left behind");
  return { files, one, none, copies };
}
