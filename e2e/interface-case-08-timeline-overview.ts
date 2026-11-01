export async function scenario8(suiteContext: {
  native: typeof import("./interface.js").native;
  records: typeof import("./interface.js").records;
  check: typeof import("./interface.js").check;
}) {
  const { native, records, check } = suiteContext;

  const state = (await native.request("activity", {
    operation: "open_window",
  })) as { overview?: { today: number } };
  records.timeline = state;
  check(
    "overview counts today's actions",
    Number(state.overview?.today) >= 3,
    state.overview,
  );
  await native.request("activity", { operation: "close_window" });
}
