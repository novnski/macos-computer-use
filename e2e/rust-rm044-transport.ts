// Real native fixture + shipped socket client/MCP process. Imported only by the VM lifecycle suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  type DriverReply,
  driverCall,
  faultProxy,
} from "./rust-rm044-transport-wire.js";
import {
  data,
  eventually,
  type Snapshot,
  type setup,
} from "./rust-system-lifecycle-helpers.js";
import { saturateEngineConnections } from "./rust-workflows-wire.js";
import { signForTests } from "./sign.js";

function unknown(reply: DriverReply) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, "engine_transport_failed");
  assert.equal(reply.error?.outcome, "unknown");
  assert.match(
    reply.error?.message ?? "",
    /delivery is unknown.*observe.*do not replay/,
  );
}

export async function verifyRm044Transport(
  lab: Awaited<ReturnType<typeof setup>>,
  pid: number,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  assert(
    existsSync(resolve(lab.root, "dist/rm044-transport-fixture")),
    "central gate must build/sign/stage the mcu-engine rm044_transport_fixture example",
  );
  signForTests(resolve(lab.root, "dist/rm044-transport-fixture"));
  const socket = resolve(lab.privateDirectory, "engine.sock");
  const target = { kind: "pid", pid };
  const path = ["Lifecycle", "Rename Window private-734296"];
  const records: object[] = [];
  let failure: unknown;
  const fresh = (session: string) =>
    eventually(
      async () =>
        data<Snapshot>(
          await lab.call(
            { method: "system_read", kind: "app", target },
            session,
          ),
        ),
      (snapshot) => Boolean(snapshot.observationId && !snapshot.truncated),
      "session-owned lifecycle authority",
    );
  try {
    for (const fault of ["drop", "too_large", "wrong_kind"] as const) {
      const proxy = await faultProxy(socket, "menu_invoke", fault);
      const client = new Client({ name: `rm044-menu-${fault}`, version: "1" });
      const before = await lab.readFixture();
      try {
        await client.connect(
          new StdioClientTransport({
            command: resolve(lab.root, "dist/mcu-server"),
            env: {
              ...Object.fromEntries(
                Object.entries(process.env).filter(
                  (entry): entry is [string, string] => entry[1] !== undefined,
                ),
              ),
              MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
              MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
              MACOS_COMPUTER_USE_ENGINE_SOCKET: proxy.path,
              MACOS_COMPUTER_USE_LOG_STDERR: "0",
            },
          }),
        );
        const menu = (await client.listTools()).tools.find(
          (tool) => tool.name === "mcu_rust_menu",
        );
        assert.equal(menu?.annotations?.readOnlyHint, false);
        assert.equal(menu?.annotations?.destructiveHint, true);
        assert.equal(menu?.annotations?.openWorldHint, true);
        assert.equal(menu?.annotations?.idempotentHint, false);
        const reply = await client.callTool({
          name: "mcu_rust_menu",
          arguments: { action: "invoke", app: String(pid), path },
        });
        assert.equal(reply.isError, true);
        const text =
          reply.content.find((item) => item.type === "text")?.text ?? "";
        assert.match(
          text,
          /engine_transport_failed:.*delivery is unknown.*do not replay/,
        );
        assert.deepEqual(reply.structuredContent, {
          ok: false,
          code: "engine_transport_failed",
          outcome: "unknown",
          message: text,
        });
        const after = await eventually(
          lab.readFixture,
          (state) => state.menuInvocations === before.menuInvocations + 1,
          "lost menu reply still delivered exactly once",
        );
        assert.equal(proxy.receipts.length, 1);
        const receipt = proxy.receipts[0];
        assert(receipt);
        assert.equal((receipt.nativeReply as DriverReply).ok, true);
        records.push({
          scenario: `MCP menu ${fault}`,
          before,
          after,
          reply,
          receipts: proxy.receipts,
        });
      } finally {
        await client.close().catch(() => {});
        await proxy.close();
        assert.deepEqual(proxy.failures, []);
      }
    }

    for (const method of ["menu_invoke", "system_action"] as const) {
      for (const fault of [
        "drop",
        "too_large",
        "wrong_kind",
        "forward",
      ] as const) {
        const session = `rm044-${method}-${fault}`;
        const before = await lab.readFixture();
        let request: Record<string, unknown> = { method, target, path };
        let expectedX: number | undefined;
        if (method === "system_action") {
          const snapshot = await fresh(session);
          const window = snapshot.windows.find((row) =>
            row.title.startsWith("changed-private-title"),
          );
          assert(window?.actionable);
          const display = snapshot.displays.find(
            (row) =>
              window.bounds.X >= row.bounds.X &&
              window.bounds.X + window.bounds.Width <=
                row.bounds.X + row.bounds.Width,
          );
          assert(display);
          expectedX =
            window.bounds.X + window.bounds.Width + 12 <=
            display.bounds.X + display.bounds.Width
              ? window.bounds.X + 8
              : window.bounds.X - 8;
          request = {
            method,
            observationId: snapshot.observationId,
            action: "move",
            windowId: window.id,
            x: expectedX,
            y: window.bounds.Y,
          };
        }
        // A missing socket cannot have sent a frame, and must not be classified as unknown.
        const missing = driverCall(
          lab.root,
          resolve(lab.privateDirectory, "absent.sock"),
          session,
          request,
        );
        missing.child.stdin.end();
        const unsent = await missing.reply;
        assert.equal(unsent.ok, false);
        assert.equal(unsent.error?.outcome, "error");
        assert.doesNotMatch(unsent.error?.message ?? "", /delivery is unknown/);
        const proxy = await faultProxy(socket, method, fault);
        try {
          const call = driverCall(
            lab.root,
            proxy.path,
            session,
            request,
            fault === "forward" ? 256 : undefined,
          );
          call.child.stdin.end();
          const reply = await call.reply;
          unknown(reply);
          const after = await eventually(
            lab.readFixture,
            (state) =>
              method === "menu_invoke"
                ? state.menuInvocations === before.menuInvocations + 1
                : state.windows[0]?.x === expectedX,
            "native delivery independently observed after lost handoff",
          );
          assert.equal(proxy.receipts.length, 1);
          const receipt = proxy.receipts[0];
          assert(receipt);
          assert.equal((receipt.nativeReply as DriverReply).ok, true);
          if (fault === "forward") assert(receipt.nativeBytes > 256);
          records.push({
            scenario: `${method} ${fault === "forward" ? "actual oversized reply" : fault}`,
            unsent,
            before,
            after,
            reply,
            receipts: proxy.receipts,
          });
        } finally {
          await proxy.close();
          assert.deepEqual(proxy.failures, []);
        }
      }
    }

    const session = "rm044-saturated-system-cancel";
    await lab.command("defer-quit");
    const snapshot = await fresh(session);
    const before = await lab.readFixture();
    const traceOffset = (await readFile(lab.trace, "utf8")).length;
    const call = driverCall(lab.root, socket, session, {
      method: "system_action",
      observationId: snapshot.observationId,
      action: "quit",
    });
    let release: (() => void) | undefined;
    try {
      await eventually(
        lab.readFixture,
        (state) => state.quitRequests === before.quitRequests + 1,
        "actual deferred quit reached native fixture",
      );
      release = await saturateEngineConnections(socket);
      const cancelledAt = performance.now();
      call.child.stdin.write("cancel\n");
      const reply = await call.reply;
      unknown(reply);
      assert(reply.traceId);
      assert(
        performance.now() - cancelledAt < 1_000,
        "active socket cancellation returns promptly",
      );
      const terminalTrace = await eventually(
        async () => (await readFile(lab.trace, "utf8")).slice(traceOffset),
        (text) =>
          text
            .slice(0, text.lastIndexOf("\n"))
            .split("\n")
            .filter(Boolean)
            .some((line) => {
              const event = JSON.parse(line) as {
                event: string;
                traceId?: string;
                fields?: {
                  operation?: string;
                  outcome?: string;
                  errorCode?: string;
                };
              };
              return (
                event.event === "span_end" &&
                event.traceId === reply.traceId &&
                event.fields?.operation === "engine.system_action" &&
                event.fields?.outcome === "unknown" &&
                event.fields?.errorCode === "native_engine_failed"
              );
            }),
        "engine acknowledged cancellation after native quit dispatch",
      );
      const cancelMs = performance.now() - cancelledAt;
      assert(
        cancelMs < 1_000,
        "native engine cancellation precedes the ordinary quit timeout",
      );
      assert.equal(
        (await lab.readFixture()).quitRequests,
        before.quitRequests + 1,
      );
      records.push({
        scenario: "saturated system cancellation",
        before,
        reply,
        cancelMs,
        terminalTrace,
      });
    } finally {
      release?.();
      call.child.stdin.end();
      if (call.child.exitCode === null && call.child.signalCode === null)
        call.child.kill();
      await call.reply.catch(() => {});
      await lab.command("cancel-quit");
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await writeFile(
      resolve(lab.privateDirectory, "rm044-transport.json"),
      JSON.stringify(
        {
          ok: !failure,
          failure: failure instanceof Error ? failure.stack : failure,
          records,
          productHooks: false,
          helper: "test-side public EngineSocketClient caller",
        },
        null,
        2,
      ),
    );
  }
}
