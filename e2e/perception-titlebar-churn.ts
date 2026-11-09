// VM E2E only: the one tree difference a paired capture tolerates, and every edge of it. Contract:
// docs/features/rust-perception.md. The fixture moves its stand-in title-bar subtree from the
// value getter, between the pair's two reads. Tolerated and refused modes share that trigger, so a
// mode that fired outside the pair cannot pass: its refused neighbours would return an image.
import assert from "node:assert/strict";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";

type State = {
  churnMode: string;
  churnRepeating: boolean;
  churnFires: number;
  churnReads: number;
  churnChildren: number;
  clicks: number;
};
type Row = {
  elementId: string;
  role?: string;
  parent?: string;
  childCount?: number;
  identifier?: string;
};
type Reply = Awaited<ReturnType<Client["callTool"]>>;
type Body = {
  data?: {
    observationId?: string;
    elements?: Row[];
    screenshot?: { pixelWidth: number; pixelHeight: number };
    dispatched?: boolean;
  };
  error?: { code?: string; message?: string };
};
type Context = {
  client: Client;
  app: string;
  statePath: string;
  tolerated: unknown[];
  refused: unknown[];
};

const marker = /fixture-private-group-marker-7db2|q{64}/;
const anchorId = "fingerprint-titlebar-anchor";
const body = (reply: Reply) => reply.structuredContent as Body;
const images = (reply: Reply) =>
  reply.content.filter((item) => item.type === "image");

async function state(context: Context) {
  return JSON.parse(await readFile(context.statePath, "utf8")) as State;
}
async function until(
  context: Context,
  check: (value: State) => boolean,
  label: string,
) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const current = await state(context);
    if (check(current)) return current;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(current)}`);
    await Bun.sleep(30);
  }
}
// Waits until the fixture has taken the command, so a later one cannot overwrite it.
async function command(context: Context, text: string) {
  const file = `${context.statePath}.cmd`;
  await writeFile(`${file}.tmp`, text);
  await rename(`${file}.tmp`, file);
  const deadline = Date.now() + 5_000;
  while (
    await lstat(file).then(
      () => true,
      () => false,
    )
  ) {
    assert.ok(Date.now() < deadline, `fixture never took command ${text}`);
    await Bun.sleep(10);
  }
}
async function seed(context: Context, children: number) {
  await command(context, `churn-seed:${children}`);
  await until(
    context,
    (value) =>
      value.churnChildren === children &&
      value.churnMode === "" &&
      value.churnFires === 0,
    `seed ${children}`,
  );
}

// Arms one mode, then runs one paired read. The fixture must fire exactly once, on the first
// value read, so the change lies between the pair's reads.
async function armedPair(context: Context, mode: string, minimumReads = 2) {
  await command(context, `churn:${mode}`);
  await until(
    context,
    (value) => value.churnMode === mode && value.churnFires === 0,
    `arm ${mode}`,
  );
  const reply = await context.client.callTool(
    {
      name: "macos_observe",
      arguments: {
        app: context.app,
        includeScreenshot: true,
        format: "json",
      },
    },
    { timeout: 60_000 },
  );
  const after = await state(context);
  assert.equal(after.churnFires, 1, `${mode} fired once`);
  assert.ok(
    after.churnReads >= minimumReads,
    `${mode} value reads: ${after.churnReads}`,
  );
  return reply;
}

// Refused neighbors must remain different on every retry, unlike the one-shot success cases.
async function sustainedPair(context: Context, mode: string, minimumReads = 2) {
  await command(context, `churn-repeat:${mode}`);
  const before = await until(
    context,
    (value) =>
      value.churnRepeating &&
      value.churnMode === mode &&
      value.churnFires === 0,
    `arm sustained ${mode}`,
  );
  try {
    const reply = await context.client.callTool(
      { name: "macos_screenshot", arguments: { app: context.app } },
      { timeout: 60_000 },
    );
    const after = await state(context);
    assert.equal(after.churnRepeating, true, `${mode} stayed armed`);
    assert.equal(after.churnMode, mode);
    assert.ok(after.churnFires >= minimumReads, `${mode} kept mutating`);
    assert.equal(
      after.churnFires,
      after.churnReads,
      `${mode} changed on every value read`,
    );
    assert.equal(after.clicks, before.clicks, `${mode} sent no input`);
    return {
      reply,
      mutation: { fires: after.churnFires, reads: after.churnReads },
    };
  } finally {
    await command(context, "churn-disarm");
    await until(
      context,
      (value) => !value.churnRepeating && value.churnMode === "",
      `disarm sustained ${mode}`,
    );
  }
}

// `before` plus the blank groups. The image is returned, and every parent named in the published
// tree is a row of that tree.
function assertTolerated(
  context: Context,
  mode: string,
  reply: Reply,
  expected: { anchorCount: number; groups: number },
) {
  const { data, error } = body(reply);
  context.tolerated.push({
    mode,
    images: images(reply).length,
    rows: data?.elements?.length,
    code: error?.code ?? null,
    message: error?.message?.slice(0, 900) ?? null,
  });
  assert.notEqual(reply.isError, true, `${mode}: ${JSON.stringify(error)}`);
  assert.equal(images(reply).length, 1, `${mode} returns one image`);
  assert.ok(data?.observationId, `${mode} publishes its observation`);
  assert.ok(data.screenshot?.pixelWidth, `${mode} describes its image`);
  const rows = data.elements ?? [];
  const ids = new Set(rows.map((row) => row.elementId));
  assert.equal(ids.size, rows.length, `${mode} published duplicate IDs`);
  for (const row of rows) {
    assert.ok(
      row.parent === undefined || ids.has(row.parent),
      `${mode} published a row whose parent is not in the tree`,
    );
  }
  const anchor = rows.find((row) => row.identifier === anchorId);
  assert.ok(anchor, `${mode} kept the title-bar anchor`);
  assert.equal(anchor.childCount, expected.anchorCount, `${mode} anchor count`);
  const groups = new Set([anchor.elementId]);
  for (const row of rows) {
    if (row.parent !== undefined && groups.has(row.parent)) {
      assert.equal(row.role, "AXGroup", `${mode} anchor subtree role`);
      groups.add(row.elementId);
    }
  }
  assert.equal(groups.size - 1, expected.groups, `${mode} published rows`);
  return rows;
}

function assertRefused(
  context: Context,
  mode: string,
  reply: Reply,
  reason: string,
  mutation: { fires: number; reads: number },
) {
  const { error } = body(reply);
  const message = error?.message ?? "";
  const refusal = {
    mode,
    mutation,
    code: error?.code ?? null,
    images: images(reply).length,
    reason: message.match(/titlebar_publication=([a-z_]+)/)?.[1] ?? null,
  };
  context.refused.push(refusal);
  assert.equal(reply.isError, true, `${mode} must refuse`);
  assert.equal(error?.code, "observation_changed", `${mode} refusal code`);
  assert.equal(refusal.images, 0, `${mode} returned pixels`);
  assert.equal(refusal.reason, reason, `${mode} refused by the wrong rule`);
  assert.doesNotMatch(JSON.stringify(error), marker);
}

export async function verifyTitlebarChurnPair(context: Context) {
  // Tolerated: one blank group appears under the button.
  await seed(context, 0);
  const first = await armedPair(context, "gain-group");
  const rows = assertTolerated(context, "gain-group", first, {
    anchorCount: 1,
    groups: 1,
  });

  // That tree still carries ordinary one-use authority.
  const counter = rows.find(
    (row) => row.identifier === "fingerprint-counter",
  )?.elementId;
  assert.ok(counter, "the counter button is in the published tree");
  const clicksBefore = (await state(context)).clicks;
  const click = await context.client.callTool({
    name: "macos_click",
    arguments: {
      observationId: body(first).data?.observationId,
      elementId: counter,
    },
  });
  assert.notEqual(click.isError, true, JSON.stringify(body(click).error));
  assert.equal(body(click).data?.dispatched, true);
  await until(
    context,
    (value) => value.clicks === clicksBefore + 1,
    "one click from the tolerated pair",
  );
  const replay = await context.client.callTool({
    name: "macos_click",
    arguments: {
      observationId: body(first).data?.observationId,
      elementId: counter,
    },
  });
  assert.equal(replay.isError, true, "the observation was one-use");
  assert.equal(body(replay).error?.code, "stale_observation");
  assert.equal((await state(context)).clicks, clicksBefore + 1);

  // Tolerated: the shape macOS 27 produced in the batch suite. A second group under the first,
  // which raises the first group's child count and leaves the button's alone.
  assertTolerated(
    context,
    "gain-nested",
    await armedPair(context, "gain-nested"),
    { anchorCount: 1, groups: 2 },
  );

  // Tolerated: the whole chain in one pair, which raises the button's count.
  await seed(context, 0);
  assertTolerated(
    context,
    "gain-chain",
    await armedPair(context, "gain-chain"),
    { anchorCount: 1, groups: 2 },
  );

  // Refused, with no image: every other difference, including this churn plus a real change.
  const refused: [string, number, string][] = [
    ["gain-labelled", 0, "gained_not_blank"],
    ["gain-button", 0, "gained_not_blank"],
    ["gain-outside", 0, "gained_outside_titlebar"],
    ["gain-off-button", 0, "gained_outside_button"],
    // 32 removals cover both reads of all eight permitted capture attempts.
    ["remove", 32, "no_gained_row"],
    ["anchor-label", 0, "shared_row_changed"],
    ["reorder", 2, "removed_or_reordered"],
    ["gain-with-value", 0, "shared_row_changed"],
  ];
  for (const [mode, children, reason] of refused) {
    await seed(context, children);
    const { reply, mutation } = await sustainedPair(context, mode);
    assertRefused(context, mode, reply, reason, mutation);
    if (mode === "gain-with-value") {
      assert.match(
        body(reply).error?.message ?? "",
        /value_fingerprint_changed=true/,
      );
    }
  }

  // Refused, with no image: the window moves. Capture may refuse before the second read, so only
  // the first read is required here.
  await seed(context, 0);
  const { reply: moved, mutation } = await sustainedPair(
    context,
    "gain-with-geometry",
    1,
  );
  context.refused.push({
    mode: "gain-with-geometry",
    mutation,
    code: body(moved).error?.code ?? null,
    images: images(moved).length,
  });
  assert.equal(images(moved).length, 0, "a moved window returned pixels");
  await seed(context, 0);
}
