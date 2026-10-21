// Imported only after the lifecycle harness verifies the VM boundary. No product test hooks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  data,
  eventually,
  refused,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

type Lab = Awaited<ReturnType<typeof setup>>;

function assertMutationLockAvailable() {
  execFileSync(
    "/usr/bin/python3",
    [
      "-c",
      [
        "import fcntl, os",
        "p=f'/private/tmp/macos-computer-use-rust-action-{os.getuid()}.lock'",
        "fd=os.open(p,os.O_RDWR|os.O_NOFOLLOW)",
        "fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)",
        "fcntl.flock(fd,fcntl.LOCK_UN)",
        "os.close(fd)",
      ].join("\n"),
    ],
    { encoding: "utf8", timeout: 1000 },
  );
}

export async function verifySystemPassiveReads(lab: Lab, pid: number) {
  const records: Record<string, unknown>[] = [];
  const path = resolve(lab.privateDirectory, "passive-ax.json");
  const read = () =>
    lab.call({
      method: "system_read",
      kind: "app",
      target: { kind: "pid", pid },
    });
  const receipt = (suffix: string) =>
    readFile(`${lab.fixturePath}.ax-${suffix}`, "utf8").catch(() => "");
  try {
    for (const kind of ["read-cancel", "action-cancel", "action-deadline"]) {
      const snapshot = data<Snapshot>(await read());
      assert(snapshot.observationId && !snapshot.truncated);
      const window = snapshot.windows.find((row) => row.actionable);
      assert(window);
      const before = await lab.readFixture();
      const token = randomUUID();
      await lab.command(`stall-title:${token}`);
      let interruptedAt = 0;
      const started = performance.now();
      const reply = await lab.call(
        kind === "read-cancel"
          ? { method: "system_read", kind: "app", target: { kind: "pid", pid } }
          : {
              method: "system_action",
              observationId: snapshot.observationId,
              action: "raise",
              windowId: window.id,
            },
        "system-a",
        kind === "action-deadline" ? 300 : 10_000,
        kind === "action-deadline"
          ? undefined
          : async () => {
              await eventually(
                () => receipt("entered"),
                (value) => value === token,
                "native AX title handler entered before cancellation",
              );
              interruptedAt = performance.now();
            },
      );
      const elapsedMs = performance.now() - (interruptedAt || started);
      const entered = await receipt("entered");
      const returnedBeforeReply = (await receipt("returned")) === token;
      records.push({
        kind,
        token,
        reply,
        elapsedMs,
        entered,
        returnedBeforeReply,
      });
      await writeFile(path, JSON.stringify({ ok: false, records }, null, 2));
      assert.equal(
        entered,
        token,
        "request reached the real native AX handler",
      );
      refused(
        reply,
        kind === "action-deadline" ? "request_timeout" : "cancelled",
      );
      assert.ok(
        elapsedMs < 700,
        "waiting request retires promptly despite native AX stall",
      );
      assert.equal(
        returnedBeforeReply,
        false,
        "late target read has not returned yet",
      );
      // A passive worker must not keep the action lock after its waiting caller has retired.
      assertMutationLockAvailable();
      await eventually(
        () => receipt("returned"),
        (value) => value === token,
        "native target eventually completed its held AX callback",
      );
      await eventually(
        lab.readFixture,
        (state) => state.command === `stall-title:${token}`,
        "fixture is responsive after the native read",
      );
      const after = await lab.readFixture();
      assert.deepEqual(
        after.windows,
        before.windows,
        "late worker dispatched no window action",
      );
      assert.equal(after.quitRequests, before.quitRequests);
      assert.equal(after.reopenRequests, before.reopenRequests);
      if (kind !== "read-cancel") {
        const raised = data<{ requiresObservation: boolean }>(
          await lab.call({
            method: "system_action",
            observationId: snapshot.observationId,
            action: "raise",
            windowId: window.id,
          }),
        );
        assert(
          raised.requiresObservation,
          "cancelled passive preflight consumed no authority",
        );
      }
      data<Snapshot>(await read());
    }
    await writeFile(path, JSON.stringify({ ok: true, records }, null, 2));
  } catch (error) {
    await writeFile(
      path,
      JSON.stringify({ ok: false, error: String(error), records }, null, 2),
    );
    throw error;
  }
}
