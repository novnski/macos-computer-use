// VM-only native fault scenarios shared by rust-menus; importing this module starts no UI.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";

export type MenuProbeState = {
  invocations: { name: string; active: boolean }[];
  menuEvents: { event: string }[];
  menuProbeMode: string;
  menuProbeReads: number;
  menuProbeStarted: boolean;
  menuProbeCompleted: boolean;
  menuProbeReplacedAncestor: boolean;
};

export async function stageMenuFixture(root: string, directory: string) {
  const source = resolve(directory, "AXActionsMenuFixture.swift");
  const parts = await Promise.all(
    ["AXActionsFixture.swift", "AXActionsMenuProbes.swift"].map((name) =>
      readFile(resolve(root, "e2e", name), "utf8"),
    ),
  );
  await writeFile(source, `${parts.join("\n")}\n`);
  return source;
}

export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 8_000;
  let value = await read();
  while (!test(value)) {
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(25);
    value = await read();
  }
  return value;
}

type ProbeContext = {
  client: Client;
  bundleId: string;
  fixtureState: string;
  tracePath: string;
  readState: () => Promise<MenuProbeState>;
  call: (args: Record<string, unknown>) => ReturnType<Client["callTool"]>;
  resultText: (reply: { content: { type: string; text?: string }[] }) => string;
  refuse: (args: Record<string, unknown>, error: RegExp) => Promise<void>;
  invoke: (path: string[], invocation: string) => Promise<MenuProbeState>;
  records: Record<string, unknown>[];
};

export async function runMenuProbes(context: ProbeContext) {
  const {
    client,
    bundleId,
    tracePath,
    readState,
    call,
    resultText,
    refuse,
    invoke,
    records,
  } = context;
  const probe = async (mode: string) => {
    await writeFile(`${context.fixtureState}.cmd`, `menu-probe ${mode}\n`);
    await eventually(
      readState,
      (state) => state.menuProbeMode === mode && !state.menuProbeStarted,
      `menu probe armed: ${mode}`,
    );
  };

  // A real native AX callback stalls; preserve timing and native fault evidence together.
  for (const [action, mode] of [
    ["list", "stall-first"],
    ["invoke", "stall-first"],
    ["invoke", "stall-second"],
  ] as const) {
    await probe(mode);
    const before = (await readState()).invocations.length;
    const started = performance.now();
    const args =
      action === "list"
        ? { action, menu: "Guard Probes" }
        : { action, path: ["Guard Probes", "Stalled Command"] };
    const result = await call(args);
    const elapsedMs = performance.now() - started;
    const atReply = await readState();
    assert.equal(result.isError, true, resultText(result));
    assert.match(resultText(result), /menu_search_incomplete/);
    assert.ok(elapsedMs < 2_800, `menu read hard wall: ${elapsedMs}ms`);
    assert.equal(
      atReply.menuProbeStarted,
      true,
      "real AX read reached the fault",
    );
    assert.equal(
      atReply.menuProbeCompleted,
      false,
      "caller did not await the stalled AX callback",
    );
    const late = await eventually(
      readState,
      (state) => state.menuProbeCompleted,
      "stalled AX callback returned",
    );
    assert.equal(
      late.invocations.length,
      before,
      "late native reply cannot dispatch",
    );
    records.push({
      args,
      mode,
      elapsedMs,
      error: resultText(result),
      atReply,
      late,
    });
    await probe("normal");
  }

  await probe("stall-second");
  const beforeCancel = (await readState()).invocations.length;
  const cancelled = new AbortController();
  const pending = client
    .callTool(
      {
        name: "mcu_rust_menu",
        arguments: {
          app: bundleId,
          action: "invoke",
          path: ["Guard Probes", "Stalled Command"],
        },
      },
      { timeout: 30_000, signal: cancelled.signal },
    )
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
  await eventually(
    readState,
    (state) => state.menuProbeStarted,
    "second invoke read entered fault",
  );
  const cancelStarted = performance.now();
  cancelled.abort();
  const cancelledReply = await pending;
  const terminal = await eventually(
    async () =>
      (await readFile(tracePath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              event: string;
              fields?: { operation?: string; outcome?: string };
            },
        ),
    (events) =>
      events.some(
        (event) =>
          event.event === "span_end" &&
          event.fields?.operation === "engine.menu_invoke" &&
          event.fields?.outcome === "cancelled",
      ),
    "engine confirmed menu cancellation",
  );
  const cancelMs = performance.now() - cancelStarted;
  assert.ok(cancelMs < 1_000, `engine cancelled promptly: ${cancelMs}ms`);
  assert.equal((await readState()).menuProbeCompleted, false);
  const afterCancel = await eventually(
    readState,
    (state) => state.menuProbeCompleted,
    "cancelled AX callback returned",
  );
  assert.equal(
    afterCancel.invocations.length,
    beforeCancel,
    "cancelled late reply cannot dispatch",
  );
  records.push({
    cancellation: cancelledReply,
    cancelMs,
    terminal,
    afterCancel,
  });
  await probe("normal");
  await invoke(["Actions", "Delegate Command"], "delegate");

  await probe("replace-ancestor");
  await refuse(
    { action: "invoke", path: ["Guard Probes", "Stalled Command"] },
    /menu_changed/,
  );
  assert.equal((await readState()).menuProbeReplacedAncestor, true);
  await probe("disable-ancestor");
  await refuse(
    { action: "invoke", path: ["Guard Probes", "Stalled Command"] },
    /menu_item_disabled/,
  );
  await probe("normal");
  await invoke(["Guard Probes", "Stalled Command"], "delegate");
}
