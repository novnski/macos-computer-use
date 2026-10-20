import assert from "node:assert/strict";

import type {
  BlockerReport,
  FixtureState,
  Observation,
} from "./rust-blockers-types.js";

export const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

export async function onScreenWindowState(
  read: () => Promise<FixtureState>,
  minimum = 1,
): Promise<FixtureState> {
  const deadline = Date.now() + 3_000;
  let state = await read();
  while ((state.windowIds?.length ?? 0) < minimum && Date.now() < deadline) {
    await Bun.sleep(25);
    state = await read();
  }
  return state;
}

export function structuredData<T>(result: { structuredContent?: unknown }): T {
  const output = result.structuredContent as
    | { ok?: boolean; data?: T }
    | undefined;
  assert.equal(output?.ok, true);
  assert.ok(output?.data);
  return output.data;
}

export const observationData = (result: { structuredContent?: unknown }) =>
  structuredData<Observation>(result);

export const blockerReportData = (result: { structuredContent?: unknown }) =>
  structuredData<BlockerReport>(result);
