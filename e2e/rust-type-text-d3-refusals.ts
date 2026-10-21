// Real guard prewrite refusals. All preference setup and process execution stays in the VM.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  readdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stopChild } from "./rust-type-text-d2-cleanup.js";
import { eventually, requireTrue } from "./rust-type-text-d2-core.js";
import {
  keys,
  type preferences,
  sameDomain,
} from "./rust-type-text-d3-preferences.js";

type Context = {
  root: string;
  bundleId: string;
  privateDirectory: string;
  journalDirectory: string;
  prefs: ReturnType<typeof preferences>;
  check: (
    name: string,
    body: () => Promise<Record<string, unknown>>,
  ) => Promise<void>;
  diagnostics: string[];
  assertGlobalUnchanged: () => void;
};
const hash = (value: Buffer) =>
  createHash("sha256").update(value).digest("hex");

export async function runD3Refusals(h: Context) {
  let sequence = 0;
  const directorySnapshot = async () => {
    if (!existsSync(h.journalDirectory)) return null;
    const result: Record<string, unknown> = {};
    for (const name of (await readdir(h.journalDirectory)).sort()) {
      const path = resolve(h.journalDirectory, name);
      const info = await lstat(path);
      result[name] = {
        mode: info.mode,
        nlink: info.nlink,
        ino: info.ino,
        size: info.size,
        sha256: info.isFile() ? hash(await readFile(path)) : null,
      };
    }
    return result;
  };
  const refuse = async (domain: string, code: string) => {
    const child = spawn(resolve(h.root, "dist/mcu-substitution-guard"), [], {
      cwd: h.root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let failure = "";
    let closed = false;
    child.once("close", () => {
      closed = true;
    });
    child.on("error", () => {
      failure = "guard spawn failed";
    });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (bytes) => {
      stdout += String(bytes);
    });
    child.stderr.on("data", (bytes) => {
      stderr += String(bytes);
    });
    try {
      child.stdin.write(JSON.stringify({ domain, seconds: 15 }) + "\n");
      await eventually(
        async () => {
          requireTrue(
            !failure && stdout.length < 64_000,
            "guard refusal output invalid",
          );
          return stdout.includes("\n");
        },
        Boolean,
        "guard refusal event missing",
      );
      const events = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; code?: string });
      requireTrue(
        events.length === 1 &&
          events[0].event === "error" &&
          events[0].code === code,
        "guard did not refuse before readiness with " + code,
      );
      await eventually(
        async () => closed,
        Boolean,
        "refused guard did not exit",
      );
      requireTrue(child.exitCode !== 0, "guard refusal exited successfully");
      requireTrue(
        stdout.trim().split("\n").length === 1,
        "guard emitted events after refusal",
      );
    } finally {
      child.stdin.end();
      await stopChild(child, "D3 refusing owner");
      h.diagnostics.push(stdout, stderr);
      await writeFile(
        resolve(h.privateDirectory, "refusal-" + ++sequence + ".json"),
        JSON.stringify({ domain, stdout, stderr }) + "\n",
        { mode: 0o600 },
      );
    }
  };

  await h.check("reserved_cf_application_ids_refused_prewrite", async () => {
    const domains = h.prefs.reservedDomains();
    requireTrue(
      new Set(domains).size === 4,
      "reserved CF selector precondition failed",
    );
    for (const domain of domains) {
      const before = await directorySnapshot();
      await refuse(domain, "substitution_guard_invalid");
      h.assertGlobalUnchanged();
      requireTrue(
        isDeepStrictEqual(await directorySnapshot(), before),
        "reserved domain touched journal storage",
      );
    }
    return {
      refusedCount: domains.length,
      noReady: true,
      globalUnchanged: true,
      storageUnchanged: true,
    };
  });

  for (const kind of ["individual", "aggregate"] as const)
    await h.check("oversized_" + kind + "_prior_refused_prewrite", async () => {
      h.prefs.seed(h.bundleId);
      try {
        h.prefs.oversized(h.bundleId, kind);
        const before = h.prefs.read(h.bundleId);
        const lengths = keys.map((key) => before[key]?.length ?? 0);
        requireTrue(
          kind === "individual"
            ? lengths.some((n) => n > 1_000_000)
            : lengths.every((n) => n <= 1_000_000) &&
                lengths.reduce((sum, n) => sum + n, 0) > 2_000_000,
          "oversized prior precondition failed",
        );
        const filesBefore = (await readdir(h.journalDirectory))
          .filter((name) => name.endsWith(".json"))
          .sort();
        await refuse(h.bundleId, "substitution_journal_failed");
        requireTrue(
          sameDomain(h.prefs.read(h.bundleId), before),
          "oversized prior refusal mutated preferences",
        );
        requireTrue(
          isDeepStrictEqual(
            (await readdir(h.journalDirectory))
              .filter((name) => name.endsWith(".json"))
              .sort(),
            filesBefore,
          ),
          "oversized prior refusal created a journal",
        );
        h.assertGlobalUnchanged();
        return {
          noReady: true,
          unchanged: true,
          priorHexLengths: lengths,
          noJournal: true,
        };
      } finally {
        h.prefs.seed(h.bundleId);
      }
    });

  for (const mode of [0o600, 0o640])
    await h.check(
      "hardlinked_existing_lock_" + mode.toString(8) + "_refused_untouched",
      async () => {
        const domain = h.bundleId + ".hardlink" + mode.toString(8);
        h.prefs.seed(domain);
        const before = h.prefs.read(domain);
        const source = resolve(
          h.privateDirectory,
          "hardlink-lock-source-" + mode.toString(8),
        );
        const path = resolve(h.journalDirectory, domain + ".lock");
        requireTrue(!existsSync(path), "hardlink lock path already exists");
        await writeFile(source, "D3 hardlink lock sentinel\n", { mode: 0o600 });
        await chmod(source, mode);
        await link(source, path);
        const snapshot = async () => {
          const info = await lstat(path);
          return {
            mode: info.mode,
            nlink: info.nlink,
            ino: info.ino,
            bytes: hash(await readFile(path)),
          };
        };
        try {
          const lockBefore = await snapshot();
          requireTrue(lockBefore.nlink === 2, "hardlink precondition failed");
          await refuse(domain, "substitution_guard_busy");
          requireTrue(
            isDeepStrictEqual(await snapshot(), lockBefore),
            "existing hardlink lock was modified",
          );
          requireTrue(
            sameDomain(h.prefs.read(domain), before),
            "hardlink refusal mutated preferences",
          );
          h.assertGlobalUnchanged();
          return {
            refused: true,
            lockUnchanged: true,
            preferencesUnchanged: true,
          };
        } finally {
          await unlink(path);
        }
      },
    );
}
