import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * The foreground policy is the user's, set in the app; the shipped default is "never". A suite
 * whose foreground mode (MACOS_COMPUTER_USE_E2E_FOREGROUND=1) exercises activation grants
 * "always" to its own private engine only, through an owner-only file in its artifact folder.
 * It never changes the shipped default or the user's setting. The engine reads the file once, at
 * start, so the caller passes the path in the launch environment of its private engine.
 */
export async function privateForegroundPolicy(directory: string) {
  const path = resolve(directory, "foreground-policy.json");
  await writeFile(
    path,
    `${JSON.stringify({ mode: "always", idleSeconds: 30 })}\n`,
    { mode: 0o600 },
  );
  return path;
}

/** The private engine reports the granted policy, so a lost file fails here, not as a refusal. */
export function assertPrivateForegroundPolicy(permissions: {
  foregroundPolicy?: { mode?: unknown; persistent?: unknown };
}) {
  assert.equal(
    permissions.foregroundPolicy?.mode,
    "always",
    `private engine foreground policy: ${JSON.stringify(permissions.foregroundPolicy)}`,
  );
  assert.equal(permissions.foregroundPolicy?.persistent, true);
}
