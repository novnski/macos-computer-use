// Canonical session enrollment for raw engine fixtures; called before their first action.
import assert from "node:assert/strict";
import type { setup } from "./rust-system-lifecycle-helpers.js";

type Lab = Awaited<ReturnType<typeof setup>>;
export function fixtureSessions(lab: Lab) {
  const opened: string[] = [];
  return {
    async open(names: string[]) {
      for (const session of names) {
        const reply = await lab.call({ method: "session_connected" }, session);
        assert.equal(
          reply.ok,
          true,
          `session enrollment ${session}: ${JSON.stringify(reply.error)}`,
        );
        opened.push(session);
      }
    },
    async close() {
      const failures: string[] = [];
      for (const session of opened.splice(0).reverse()) {
        try {
          const reply = await lab.call(
            { method: "session_disconnected" },
            session,
          );
          if (!reply.ok)
            failures.push(`${session}: ${JSON.stringify(reply.error)}`);
        } catch (error) {
          failures.push(`${session}: ${String(error)}`);
        }
      }
      if (failures.length)
        throw new Error(`fixture session cleanup: ${failures.join("; ")}`);
    },
  };
}
