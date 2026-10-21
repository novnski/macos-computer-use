// VM lifecycle evidence around one real action; never retries or alters native lookup behavior.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Reply, setup } from "./rust-system-lifecycle-helpers.js";

type Lab = Awaited<ReturnType<typeof setup>>;

async function observe(lab: Lab) {
  const fixture = await lab.readFixture();
  try {
    const read = (field: string) =>
      execFileSync("/bin/ps", ["-ww", "-p", String(fixture.pid), "-o", field], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
      }).trim();
    return {
      fixture,
      process: {
        pid: fixture.pid,
        executable: read("comm="),
        start: read("lstart="),
      },
    };
  } catch (error) {
    return { fixture, process: null, processError: String(error) };
  }
}

export async function recordSystemIdentity(
  lab: Lab,
  action: () => Promise<Reply>,
) {
  const before = await observe(lab);
  let reply: Reply | undefined;
  let failure: unknown;
  try {
    reply = await action();
    return reply;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const after = await observe(lab).catch((error: unknown) => ({
      fixture: null,
      process: null,
      observationError: String(error),
    }));
    await writeFile(
      resolve(lab.privateDirectory, "native-lookup.json"),
      JSON.stringify(
        {
          historicalRegression: {
            run: "mcu-macos-27b/out/2026-10-21T15-34-13-989Z",
            artifact: "artifacts/rust-system-lifecycle-1792596863539",
            summary: "14/24; Activate unknown(application_not_found)",
            fixturePid: 1321,
            evidence: [
              "summary.json",
              "private/receipts.json",
              "private/fixture.json",
              "private/fixture-cleanup.json",
            ],
          },
          followupRegression: {
            run: "mcu-macos-27b/out/2026-10-21T15-48-56-377Z",
            artifact: "artifacts/rust-system-lifecycle-1792597747267",
            requestId: "2a92afcf-22dd-4a85-8025-b6d67eeb2ce4",
            fixturePid: 1310,
            summary:
              "14/24; Activate unknown(application_not_found), same native process before/after",
            evidence: [
              "summary.json",
              "private/native-lookup.json",
              "private/fixture-cleanup.json",
            ],
          },
          before,
          reply: reply ?? null,
          error: failure === undefined ? null : String(failure),
          after,
          scope:
            "one ordinary native Activate; no forced direct-lookup miss and no replay",
        },
        null,
        2,
      ),
    );
    if (reply?.ok) {
      assert.equal(before.process?.executable, lab.binary);
      assert.equal(after.fixture?.pid, before.fixture.pid);
      assert.equal(after.fixture?.instance, before.fixture.instance);
      assert.equal(after.process?.executable, lab.binary);
      assert.equal(after.process?.start, before.process?.start);
    }
  }
}
