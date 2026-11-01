// Invoked only after the lifecycle harness has verified its VM and launched the native fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  data,
  eventually,
  refused,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";

export async function verifyRetainedCategoryPolicy(
  lab: Awaited<ReturnType<typeof setup>>,
  pid: number,
) {
  const infoPath = resolve(lab.bundlePath, "Contents/Info.plist");
  const original = await readFile(infoPath, "utf8");
  const backup = resolve(lab.privateDirectory, "category-info.plist");
  const settings = resolve(lab.privateDirectory, "category-settings.plist");
  const records: Record<string, unknown>[] = [];
  let moved = false;
  let completed = false;
  const read = () =>
    lab.call(
      { method: "system_read", kind: "app", target: { kind: "pid", pid } },
      "category-probe",
    );
  async function setPolicy(contents: string) {
    await writeFile(
      settings,
      `<?xml version="1.0"?><plist version="1.0"><dict><key>InterfaceSettings</key><dict>${contents}</dict></dict></plist>`,
    );
    execFileSync("defaults", ["import", lab.settingsDomain, settings]);
  }
  async function restoreInfo() {
    if (moved) {
      await rename(backup, infoPath);
      moved = false;
    }
    await writeFile(infoPath, original);
  }
  const waitAllowed = () =>
    eventually(
      read,
      (reply) => reply.ok,
      "category policy allows valid absent category",
    );
  try {
    for (const [kind, content, policy] of [
      [
        "finance",
        "<string>public.app-category.finance</string>",
        "<key>blockFinance</key><true/>",
      ],
      [
        "developer",
        "<string>public.app-category.developer-tools</string>",
        "<key>blockDeveloperTools</key><true/>",
      ],
      [
        "wrong-type",
        "<integer>1</integer>",
        "<key>blockFinance</key><true/><key>blockDeveloperTools</key><true/>",
      ],
      [
        "malformed",
        null,
        "<key>blockFinance</key><true/><key>blockDeveloperTools</key><true/>",
      ],
      [
        "missing",
        null,
        "<key>blockFinance</key><true/><key>blockDeveloperTools</key><true/>",
      ],
    ] as const) {
      await restoreInfo();
      const snapshot = data<Snapshot>(
        await lab.call({
          method: "system_read",
          kind: "app",
          target: { kind: "pid", pid },
        }),
      );
      assert(snapshot.observationId);
      const window = snapshot.windows.find((row) => row.actionable);
      assert(window);
      const before = await lab.readFixture();
      if (kind === "missing") {
        await rename(infoPath, backup);
        moved = true;
      } else
        await writeFile(
          infoPath,
          kind === "malformed"
            ? "invalid plist"
            : original.replace(
                "</dict>",
                `<key>LSApplicationCategoryType</key>${content}</dict>`,
              ),
        );
      await setPolicy(policy);
      const expectedCode =
        kind === "finance" || kind === "developer"
          ? "consent_denied"
          : "policy_category_unavailable";
      const observed: Record<string, unknown> = { kind, before, expectedCode };
      records.push(observed);
      observed.read = await eventually(
        read,
        (reply) => !reply.ok && reply.error?.code === expectedCode,
        `${kind}: retained category policy refuses metadata`,
      );
      const action = await lab.call({
        method: "system_action",
        observationId: snapshot.observationId,
        action: "raise",
        windowId: window.id,
      });
      observed.action = action;
      refused(action, expectedCode);
      const after = await lab.readFixture();
      observed.after = after;
      assert.deepEqual(
        after,
        before,
        "policy refusal dispatches no native mutation",
      );
      // Keep the enabled rule: a readable plist with no category must differ from missing metadata.
      await restoreInfo();
      observed.noCategory = await waitAllowed();
      const resumed = data<{ requiresObservation: boolean }>(
        await lab.call({
          method: "system_action",
          observationId: snapshot.observationId,
          action: "raise",
          windowId: window.id,
        }),
      );
      assert(
        resumed.requiresObservation,
        "policy refusal preserves original action authority",
      );
    }
    await setPolicy("");
    await writeFile(
      infoPath,
      original.replace(
        "</dict>",
        "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string></dict>",
      ),
    );
    await waitAllowed();
    await restoreInfo();
    const explicit = data<Snapshot>(
      await lab.call({
        method: "system_read",
        kind: "app",
        target: { kind: "pid", pid },
      }),
    );
    assert(explicit.observationId);
    const explicitWindow = explicit.windows.find((row) => row.actionable);
    assert(explicitWindow);
    await writeFile(infoPath, "invalid plist");
    await setPolicy(
      `<key>blockedApps</key><array><dict><key>key</key><string>${lab.bundleId}</string><key>name</key><string>Fixture</string></dict></array>`,
    );
    await eventually(
      read,
      (reply) => !reply.ok && reply.error?.code === "consent_denied",
      "explicit rule still blocks without category metadata",
    );
    const explicitReply = await lab.call({
      method: "system_action",
      observationId: explicit.observationId,
      action: "raise",
      windowId: explicitWindow.id,
    });
    records.push({ kind: "explicit-block", reply: explicitReply });
    refused(explicitReply, "consent_denied");
    // A finance-labelled control proves the one-second policy cache has observed disabled rules.
    await setPolicy("");
    await writeFile(
      infoPath,
      original.replace(
        "</dict>",
        "<key>LSApplicationCategoryType</key><string>public.app-category.finance</string></dict>",
      ),
    );
    await waitAllowed();
    await rename(infoPath, backup);
    moved = true;
    const disabledRead = data<Snapshot>(await read());
    assert(
      disabledRead.observationId,
      "disabled category rules do not require category metadata",
    );
    records.push({ kind: "disabled-unavailable", read: disabledRead });
    completed = true;
  } finally {
    try {
      await restoreInfo();
    } finally {
      try {
        execFileSync("defaults", ["delete", lab.settingsDomain], {
          stdio: "ignore",
        });
      } catch {}
      await writeFile(
        resolve(lab.privateDirectory, "category-policy.json"),
        JSON.stringify(
          {
            ok: completed,
            records,
            scope: "native policy and metadata cases; no forced inventory miss",
          },
          null,
          2,
        ),
      );
    }
  }
}
