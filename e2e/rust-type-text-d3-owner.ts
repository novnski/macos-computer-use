// Exercise the real independent owner executable and its persisted recovery contract in a VM.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { appendFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stopChild } from "./rust-type-text-d2-cleanup.js";
import { eventually, requireTrue } from "./rust-type-text-d2-core.js";
import { type DomainState, keys } from "./rust-type-text-d3-preferences.js";

type Event = {
  event: string;
  reason?: string;
  restoration?: Record<string, string>;
  code?: string;
  suspended?: string[];
  alreadyOff?: string[];
};
export type Journal = {
  path: string;
  raw: string;
  data: Record<string, unknown>;
  ownerPid: number;
};
export type OwnerContext = {
  root: string;
  bundleId: string;
  privateDirectory: string;
  baseline: DomainState;
  check: (
    name: string,
    body: () => Promise<Record<string, unknown>>,
  ) => Promise<void>;
  oneJournal: (expected?: DomainState) => Promise<Journal>;
  noJournal: () => Promise<unknown>;
  restore: () => Promise<unknown>;
  suspended: () => Promise<unknown>;
  killExact: (pid: number, expected: string) => void;
  alive: (pid: number) => boolean;
  diagnostics: string[];
};

export async function runD3Owner(h: OwnerContext) {
  const owners = new Set<ChildProcessWithoutNullStreams>();
  const outputs: Record<
    string,
    { stdout: string; stderr: string; failure: string }
  > = {};
  const changed = keys
    .filter(
      (key) =>
        h.baseline[key] !== h.baseline.WebAutomaticDashSubstitutionEnabled,
    )
    .sort();
  let sequence = 0;
  const start = async (seconds = 15) => {
    const child = spawn(resolve(h.root, "dist/mcu-substitution-guard"), [], {
      cwd: h.root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    owners.add(child);
    const events: Event[] = [];
    const output = { stdout: "", stderr: "", failure: "" };
    const name = "owner-" + ++sequence;
    outputs[name] = output;
    child.on("error", () => {
      output.failure = "owner_spawn_failed";
    });
    child.stdin.on("error", () => {
      output.failure = "owner_stdin_failed";
    });
    child.stdout.on("data", (chunk) => {
      output.stdout += String(chunk);
      if (output.stdout.length >= 64_000) {
        output.failure = "unbounded_owner_output";
        return;
      }
      const complete = output.stdout.split("\n").slice(0, -1);
      try {
        events.splice(
          0,
          events.length,
          ...complete.map((line) => JSON.parse(line) as Event),
        );
      } catch {
        output.failure = "invalid_owner_json";
      }
    });
    child.stderr.on("data", (chunk) => {
      output.stderr += String(chunk);
    });
    child.stdin.write(JSON.stringify({ domain: h.bundleId, seconds }) + "\n");
    const ready = async () => {
      const event = await eventually(
        async () => {
          requireTrue(!output.failure, output.failure);
          requireTrue(
            !events.some((event) => event.event === "error"),
            "owner returned error before ready",
          );
          return events.find((event) => event.event === "ready");
        },
        Boolean,
        "owner ready event absent",
      );
      requireTrue(
        isDeepStrictEqual([...(event?.suspended ?? [])].sort(), changed),
        "owner ready suspended key set mismatch",
      );
      requireTrue(
        isDeepStrictEqual(event?.alreadyOff, [
          "WebAutomaticDashSubstitutionEnabled",
        ]),
        "owner ready already-off set mismatch",
      );
      await h.suspended();
      return h.oneJournal(h.baseline);
    };
    const finished = async (reason: string) => {
      const event = await eventually(
        async () => events.find((item) => item.event === "finished"),
        Boolean,
        "owner finished event absent",
      );
      requireTrue(
        event?.reason === reason,
        "owner restoration reason mismatch",
      );
      requireTrue(
        isDeepStrictEqual(
          Object.keys(event.restoration ?? {}).sort(),
          changed,
        ) &&
          Object.values(event.restoration ?? {}).every(
            (value) => value === "restored",
          ),
        "owner restore not confirmed",
      );
      await h.restore();
      await h.noJournal();
      await eventually(
        async () => child.exitCode !== null || child.signalCode !== null,
        Boolean,
        "owner did not exit",
      );
      await writeFile(
        resolve(h.privateDirectory, name + ".json"),
        JSON.stringify(output) + "\n",
        { mode: 0o600 },
      );
      owners.delete(child);
      return event;
    };
    return { child, ready, finished };
  };
  try {
    for (const mode of ["eof", "sigterm", "deadline"] as const)
      await h.check("owner_" + mode + "_exact_restore", async () => {
        const owner = await start(mode === "deadline" ? 1 : 15);
        const journal = await owner.ready();
        requireTrue(
          journal.ownerPid === owner.child.pid,
          "journal PID is not independent owner",
        );
        if (mode === "eof") owner.child.stdin.end();
        if (mode === "sigterm") owner.child.kill("SIGTERM");
        const event = await owner.finished(
          mode === "eof"
            ? "closed"
            : mode === "sigterm"
              ? "terminated"
              : "deadline",
        );
        return {
          independentOwner: true,
          reason: event?.reason,
          exactRestore: true,
        };
      });

    await h.check(
      "journal_recovers_live_reused_pid_without_signalling_it",
      async () => {
        const original = await start();
        const journal = await original.ready();
        h.killExact(journal.ownerPid, "mcu-substitution-guard");
        await eventually(
          async () => !h.alive(journal.ownerPid),
          Boolean,
          "killed owner did not exit",
        );
        owners.delete(original.child);
        // Both PIDs exist, but neither start identity belongs to the journal's former owner.
        // This must recover, not skip solely because kill(pid, 0) succeeds or signal that PID.
        const stale = {
          ...journal.data,
          ownerPid: process.pid,
          ownerStart: 1,
          workerPid: process.pid,
          workerStart: 1,
        };
        await writeFile(journal.path, JSON.stringify(stale) + "\n", {
          mode: 0o600,
        });
        await appendFile(
          resolve(h.privateDirectory, "recovery-journals.jsonl"),
          JSON.stringify(stale) + "\n",
          { mode: 0o600 },
        );
        const next = await start();
        const recovered = await next.ready();
        requireTrue(
          recovered.ownerPid !== process.pid && h.alive(process.pid),
          "recovery signalled unrelated reused PID",
        );
        // ready() checks the new journal's priors against the original baseline. Merely
        // keeping false from the stranded suspension cannot pass this assertion.
        next.child.stdin.end();
        await next.finished("closed");
        return {
          staleIdentityRecovered: true,
          unrelatedProcessAlive: true,
          exactRestore: true,
        };
      },
    );
  } finally {
    for (const child of owners) {
      if (child.pid === undefined) continue;
      child.stdin.end();
      await stopChild(child, "D3 owner cleanup");
    }
    for (const [name, output] of Object.entries(outputs)) {
      h.diagnostics.push(output.stdout, output.stderr);
      await writeFile(
        resolve(h.privateDirectory, name + ".json"),
        JSON.stringify(output) + "\n",
        { mode: 0o600 },
      );
    }
  }
}
