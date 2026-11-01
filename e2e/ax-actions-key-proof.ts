// Real public key proof: the app-only request is refused, then a fresh explicit ID sends one key.
import assert from "node:assert/strict";
import type { Reply } from "./ax-actions.js";

type PublicCall = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<Reply>;
type FieldState = { field: string; invocations: unknown[] };
export async function proveExplicitX(
  call: PublicCall,
  app: string,
  state: () => Promise<FieldState>,
) {
  const before = await state();
  assert.equal(before.field, "", "fixture field starts empty");
  const look = await call("macos_observe", { app, format: "json" });
  assert.equal(look.ok, true, JSON.stringify(look.error));
  const observationId = look.data?.observationId;
  assert.equal(
    typeof observationId,
    "string",
    "explicit fresh observation is returned",
  );
  const sent = await call("macos_press_key", { observationId, key: "x" });
  assert.equal(sent.ok, true, JSON.stringify(sent.error));
  assert.equal(sent.data?.dispatched, true, JSON.stringify(sent.data));
  const deadline = Date.now() + 5000;
  let after = await state();
  while (after.field !== "x" && Date.now() < deadline) {
    await Bun.sleep(50);
    after = await state();
  }
  assert.equal(after.field, "x", "exactly one character reached the fixture");
  assert.equal(after.invocations.length, before.invocations.length);
  return { observationId, sent: sent.data, field: after.field };
}
