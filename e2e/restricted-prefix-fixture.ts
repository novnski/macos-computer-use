// VM fixture readback and boundary proof. The chosen button index comes from a real 500-row read.
import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
export type Row = {
  id?: string;
  elementId?: string;
  identifier?: string;
  parent?: string;
  role?: string;
  actions?: string[];
};
export const rowId = (row: Row) => row.id ?? row.elementId ?? "";

export function retainedPressButton(rows: Row[], receipts: unknown[]) {
  const labeled = rows.filter((row) => row.identifier === "prefix-control-100");
  receipts.push({
    path: "retained-press-target",
    rows: labeled.map((row) => ({
      id: rowId(row),
      parent: row.parent,
      role: row.role,
      press: row.actions?.includes("AXPress") ?? false,
    })),
  });
  const buttons = labeled.filter((row) => row.role === "AXButton");
  assert.equal(buttons.length, 1, "one retained native button");
  const button = buttons[0];
  assert.ok(button.actions?.includes("AXPress"), "button advertises AXPress");
  return button;
}
type FixtureState = {
  pid: number;
  mode: string;
  clicks: number;
  mouseEvents: number;
  commandSerial: number;
  boundaryIndex: number;
  sharedTailIndex: number;
  tailValueReads: number;
};
export async function until(test: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 15_000;
  while (!(await test())) {
    assert.ok(Date.now() < deadline, label);
    await Bun.sleep(30);
  }
}
export function prefixFixtureIO(path: string) {
  const state = async () =>
    JSON.parse(await readFile(path, "utf8")) as FixtureState;
  const effects = async () => {
    const value = await state();
    assert.ok(
      Number.isSafeInteger(value.clicks) &&
        Number.isSafeInteger(value.mouseEvents),
      "native effect counters are present",
    );
    return { clicks: value.clicks, mouseEvents: value.mouseEvents };
  };
  const command = async (mode: string) => {
    const prior = await state();
    await writeFile(`${path}.cmd.tmp`, mode);
    await rename(`${path}.cmd.tmp`, `${path}.cmd`);
    await until(async () => {
      const value = await state();
      return value.mode === mode && value.commandSerial > prior.commandSerial;
    }, `fixture command ${mode}`);
  };
  return { state, effects, command };
}
function verifiedRows(data: Record<string, unknown> | undefined) {
  assert.ok(data && Array.isArray(data.elements));
  assert.equal(data.elements.length, 500);
  assert.equal(data.truncated, true);
  assert.notEqual(data.truncatedByTime, true);
  assert.equal(data.appUnresponsive, undefined);
  const rows = data.elements as Row[];
  const ids = rows.map(rowId);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, rows.length);
  return rows;
}
export async function preparePrefixBoundary(
  initial: Record<string, unknown> | undefined,
  fixture: ReturnType<typeof prefixFixtureIO>,
  observe: () => Promise<Record<string, unknown> | undefined>,
) {
  const initialRows = verifiedRows(initial);
  const root = initialRows.find(
    (row) => row.identifier === "prefix-fixture-root",
  );
  assert.ok(root, "fixture exposes its stable structural root");
  const rootId = rowId(root);
  const byId = new Map(
    initialRows.map((row, rank) => [rowId(row), { row, rank }]),
  );
  const nearBoundary = initialRows.flatMap((row, rank) => {
    const match = row.identifier?.match(/^prefix-control-(\d+)$/);
    if (!match || rank < 436) return [];
    // AppKit can expose the identifier on a child beneath the control's wrapper. Move the
    // whole native branch, so its first row, not the labeled leaf, must be near the cap.
    let branch = { row, rank };
    const seen = new Set<string>();
    while (branch.row.parent !== rootId) {
      const parent = branch.row.parent;
      assert.ok(
        parent && !seen.has(parent),
        "control has an acyclic fixture-root ancestry",
      );
      seen.add(parent);
      const ancestor = byId.get(parent);
      assert.ok(ancestor, "control ancestry is present in the actual read");
      branch = ancestor;
    }
    return branch.rank >= 436
      ? [
          {
            row,
            index: Number(match[1]),
            rank,
            branchRank: branch.rank,
            branchId: rowId(branch.row),
          },
        ]
      : [];
  });
  const dropped = nearBoundary[0];
  const sharedTail = nearBoundary.at(-1);
  assert.ok(
    dropped && sharedTail && dropped !== sharedTail,
    "two fixture controls near the real row cap",
  );
  assert.ok(
    dropped.index > 100 &&
      dropped.index < sharedTail.index &&
      sharedTail.index < 610,
  );
  assert.equal(
    initialRows.some((row) => row.identifier === "prefix-control-610"),
    false,
  );
  await fixture.command(
    `configure-boundary:${dropped.index}:${sharedTail.index}`,
  );
  const configured = await fixture.state();
  assert.equal(configured.boundaryIndex, dropped.index);
  assert.equal(configured.sharedTailIndex, sharedTail.index);
  await fixture.command("boundary");
  const before = verifiedRows(await observe());
  const after = verifiedRows(await observe());
  const beforeIds = new Set(before.map(rowId));
  const afterIds = new Set(after.map(rowId));
  const lost = before.filter((row) => !afterIds.has(rowId(row)));
  const gained = after.filter((row) => !beforeIds.has(rowId(row)));
  assert.ok(
    lost.some((row) => rowId(row) === rowId(dropped.row)),
    "configured boundary control actually disappears",
  );
  assert.ok(
    gained.some((row) => row.identifier === "prefix-control-610"),
    "unseen replacement actually enters the observed suffix",
  );
  const sharedBefore = before.filter((row) => afterIds.has(rowId(row)));
  const sharedAfter = after.filter((row) => beforeIds.has(rowId(row)));
  assert.ok(
    sharedBefore.length >= 436,
    "shared native IDs are nonvacuous and stable",
  );
  assert.deepEqual(
    sharedBefore,
    sharedAfter,
    "every shared row and order stay equal",
  );
  const prefixLength = before.findIndex(
    (row, index) => rowId(row) !== rowId(after[index]),
  );
  assert.ok(prefixLength >= 436 && prefixLength < 500);
  assert.equal(
    rowId(before[prefixLength]),
    dropped.branchId,
    "membership churn begins at the configured control branch",
  );
  assert.ok(
    after.findIndex((row) => rowId(row) === rowId(sharedTail.row)) >
      prefixLength,
    "fingerprint probe changes a shared row after the prefix",
  );
  const prefix = before.slice(0, prefixLength);
  const retained = new Set<string>();
  for (const row of prefix) {
    assert.ok(row.parent === undefined || retained.has(row.parent));
    retained.add(rowId(row));
  }
  const describe = (row: Row) => ({
    id: rowId(row),
    identifier: row.identifier,
  });
  return {
    dropped: dropped.row,
    prefixIds: [...retained],
    proof: {
      rowLimit: 500,
      prefixLength,
      dropped: {
        ...describe(dropped.row),
        index: dropped.index,
        rank: dropped.rank,
        branchRank: dropped.branchRank,
        branchId: dropped.branchId,
      },
      sharedTail: {
        ...describe(sharedTail.row),
        index: sharedTail.index,
        rank: sharedTail.rank,
      },
      lost: lost.map(describe),
      gained: gained.map(describe),
      sharedCount: before.length - lost.length,
    },
  };
}
