import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { Cursor } from "./activity.js";
export async function phase2(suiteContext: {
  beforeCover: Cursor | undefined;
  blocked: typeof import("./activity.js").blocked;
  fixtureCommand: typeof import("./activity.js").fixtureCommand;
  until: typeof import("./activity.js").until;
  feedback: typeof import("./activity.js").feedback;
  agentA: Client;
  sessionA: string;
  check: typeof import("./activity.js").check;
  observe: typeof import("./activity.js").observe;
  field: typeof import("./activity.js").field;
  call: typeof import("./activity.js").call;
  canary: typeof import("./activity.js").canary;
  fixtureState: typeof import("./activity.js").fixtureState;
  sleep: typeof import("./activity.js").sleep;
  missingCanary: typeof import("./activity.js").missingCanary;
  byTitle: typeof import("./activity.js").byTitle;
  fixtureId: typeof import("./activity.js").fixtureId;
  evidence: typeof import("./activity.js").evidence;
  redact: typeof import("./activity.js").redact;
  storeEntries: typeof import("./activity.js").storeEntries;
  secretsOnDisk: typeof import("./activity.js").secretsOnDisk;
  store: typeof import("./activity.js").store;
  mode: typeof import("./activity.js").mode;
  activity: typeof import("./activity.js").activity;
  agentB: Client;
  sessionB: string;
}) {
  const {
    beforeCover,
    blocked,
    fixtureCommand,
    until,
    feedback,
    agentA,
    sessionA,
    check,
    observe,
    field,
    call,
    canary,
    fixtureState,
    sleep,
    missingCanary,
    byTitle,
    fixtureId,
    evidence,
    redact,
    storeEntries,
    secretsOnDisk,
    store,
    mode,
    activity,
    agentB,
    sessionB,
  } = suiteContext;

  if (beforeCover?.covered)
    blocked.push({
      check: "cursor fades when its target window is covered",
      reason: "another app's window already covers the fixture window",
    });
  else {
    await fixtureCommand("cover");
    const covered = await until(
      () => feedback(agentA),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.session === sessionA && cursor.covered && cursor.alpha === 0,
        ),
      4000,
    );
    await fixtureCommand("uncover");
    const uncovered = await until(
      () => feedback(agentA),
      (value) =>
        value.cursors.some(
          (cursor) =>
            cursor.session === sessionA &&
            !cursor.covered &&
            cursor.alpha === 1,
        ),
      4000,
    );
    check(
      "cursor fades when its target window is covered and returns after",
      covered.ok && uncovered.ok,
      {
        covered: covered.value.cursors,
        uncovered: uncovered.value.cursors,
      },
    );
  }
  // Back behind the user's windows: the fixture was in front only for the coverage check.
  await fixtureCommand("back");

  // ---------- timeline content, secrets and file modes ----------
  let state = await observe(agentA);
  const fieldA = field(state.elements, "A");
  const setValue = await call(agentA, "macos_set_value", {
    observationId: state.observationId,
    elementId: fieldA,
    text: canary,
    summary: "Fills field A with a test value",
  });
  const valueAfterSet = (
    await until(fixtureState, (value) => value.values?.[0] === canary, 2000)
  ).value.values?.[0];
  state = await observe(agentA);
  const typed = await call(agentA, "macos_type_text", {
    observationId: state.observationId,
    text: canary,
    summary: "Types a test value",
  });
  state = await observe(agentA);
  const key = await call(agentA, "macos_press_key", {
    observationId: state.observationId,
    key: "x",
    summary: "Presses one key",
  });
  // A known pre-dispatch refusal leaves the observation usable; a dispatched click consumes it.
  await sleep(300);
  state = await observe(agentA);
  const beforeSelect = await fixtureState();
  const select = await call(agentA, "macos_select_text", {
    observationId: state.observationId,
    elementId: field(state.elements, "B"),
    text: missingCanary,
    summary: "Selects text that is not there",
  });
  const afterSelect = await fixtureState();
  const preflightSafe =
    select.error?.code === "text_not_found" &&
    JSON.stringify(afterSelect.values) ===
      JSON.stringify(beforeSelect.values) &&
    JSON.stringify(afterSelect.presses) ===
      JSON.stringify(beforeSelect.presses);
  const preserved = preflightSafe
    ? await call(agentA, "macos_click", {
        observationId: state.observationId,
        elementId: byTitle(state.elements, "Press A"),
        summary: "Clicks using authority preserved by refusal",
      })
    : undefined;
  const afterClick = await until(
    fixtureState,
    (value) => value.presses?.[0] === (beforeSelect.presses?.[0] ?? -1000) + 1,
    2000,
  );
  // Only retry the old authority after a known successful dispatch, never after an uncertain result.
  const stale = preserved?.ok
    ? await call(agentA, "macos_click", {
        observationId: state.observationId,
        elementId: byTitle(state.elements, "Press A"),
        summary: "Clicks with a consumed observation",
      })
    : undefined;
  await sleep(200);
  const afterStale = await fixtureState();
  const js = await call(agentA, "js", {
    code: `var app = await cua.getApp(${JSON.stringify(fixtureId)}); var tree = await app.getAXState({emit:false,disableDiffing:true}); var line = tree.split('\\n').find(row => row.includes('AXTextField') && row.includes(${JSON.stringify(canary)})); if (!line) throw Error('field A missing from JS observation'); var index = Number(line.match(/\\[(\\d+)\\]/)[1]); await app.setValue(index, ${JSON.stringify(`${canary}-js`)}, {summary: "Sets field A through cua"}); var mine = await cua.getActivity({emit:false}); nodeRepl.write(JSON.stringify({sessions: [...new Set(mine.map(e => e.session))], summaries: mine.map(e => e.summary)}));`,
  });
  evidence.actions = redact({
    setValue: setValue.error ?? "ok",
    typed: typed.error ?? "ok",
    key: key.error ?? "ok",
    select: select.error ?? "ok",
    preserved: preserved?.error ?? (preserved?.ok ? "ok" : "not attempted"),
    stale: stale?.error ?? (stale?.ok ? "ok" : "not attempted"),
  });
  check(
    "set_value with the canary dispatched",
    setValue.ok && valueAfterSet === canary,
  );
  check(
    "an absent selection preserves authority; dispatch consumes it and blocks a duplicate",
    preflightSafe &&
      preserved?.ok === true &&
      afterClick.ok &&
      stale?.error?.code === "stale_observation" &&
      JSON.stringify(afterStale.presses) ===
        JSON.stringify(afterClick.value.presses),
    {
      select: select.error?.code,
      preserved: preserved?.error,
      stale: stale?.error?.code,
      before: beforeSelect,
      afterSelect,
      afterClick: afterClick.value,
      afterStale,
    },
  );
  // Timeline writes are batched off the action path: wait for the last action's line.
  const entries = (
    await until(storeEntries, (rows) =>
      rows.some((entry) => entry.summary === "Sets field A through cua"),
    )
  ).value;
  evidence.storeEntries = redact(entries);
  const mine = entries.filter((entry) => entry.session === sessionA);
  const summaryOf = (text: string) =>
    mine.find((entry) => entry.summary === text);
  const setEntry = summaryOf("Fills field A with a test value");
  check(
    "timeline entry: time, session, client, app, operation, summary, outcome",
    typeof setEntry?.time === "string" &&
      setEntry.client === "Activity Agent A" &&
      setEntry.app === "Activity Fixture" &&
      setEntry.bundleId === fixtureId &&
      setEntry.operation === "set_value" &&
      setEntry.outcome === "success",
    setEntry,
  );
  check(
    "failures record their error code only",
    summaryOf("Clicks with a consumed observation")?.error ===
      "stale_observation" &&
      summaryOf("Selects text that is not there")?.outcome === "error" &&
      entries.every((entry) => entry.message === undefined),
    {
      stale: summaryOf("Clicks with a consumed observation"),
      select: summaryOf("Selects text that is not there"),
    },
  );
  check(
    "typed text, key names and values are never fields of an entry",
    entries.every(
      (entry) =>
        !["text", "key", "value", "path", "keys"].some((name) => name in entry),
    ) &&
      summaryOf("Presses one key")?.operation === "press_key" &&
      summaryOf("Types a test value")?.operation === "type_text",
  );
  check(
    "cua actions carry their summary into the same session",
    summaryOf("Sets field A through cua")?.operation === "set_value" &&
      js.text.includes(`"sessions":["${sessionA}"]`) &&
      (await fixtureState()).values?.[0] === `${canary}-js`,
    js.text.slice(-400),
  );
  const leaks = await secretsOnDisk(store);
  check(
    "the typed canary never appears in any file of the activity store",
    leaks.length === 0,
    leaks,
  );
  check(
    "expired seed entries and the torn line were pruned",
    !entries.some((entry) => String(entry.id).startsWith("expired-")) &&
      entries.some(
        (entry) =>
          entry.id === "recent-0" &&
          entry.outcome === "success" &&
          entry.state === "finished",
      ) &&
      !(await readFile(resolve(store, "timeline.jsonl"), "utf8")).includes(
        "torn",
      ),
  );
  check(
    "an orphan thumbnail is removed at load",
    !existsSync(resolve(store, "thumbnails/orphan.jpg")),
  );
  const modes = {
    directory: (await mode(store)).toString(8),
    timeline: (await mode(resolve(store, "timeline.jsonl"))).toString(8),
    lock: (await mode(resolve(store, "timeline.lock"))).toString(8),
    thumbnails: (await mode(resolve(store, "thumbnails"))).toString(8),
  };
  check(
    "store directory is 0700 and its files 0600",
    modes.directory === "700" &&
      modes.thumbnails === "700" &&
      modes.timeline === "600" &&
      modes.lock === "600",
    modes,
  );

  // ---------- per-session scoping ----------
  const listA = await activity(agentA);
  const listB = await activity(agentB);
  check(
    "macos_activity returns only the caller's own entries",
    listA.entries.length > 0 &&
      listA.entries.every((entry) => entry.session === sessionA) &&
      listB.entries.length > 0 &&
      listB.entries.every((entry) => entry.session === sessionB) &&
      !listA.entries.some(
        (entry) => entry.summary === "Presses B for the activity test",
      ) &&
      !listB.entries.some((entry) => String(entry.summary).includes("A")),
    { a: listA.entries.length, b: listB.entries.map((entry) => entry.summary) },
  );
  check(
    "seeded entries from another session are not returned",
    !listA.entries.some((entry) => entry.session === "seed-session"),
  );
}
