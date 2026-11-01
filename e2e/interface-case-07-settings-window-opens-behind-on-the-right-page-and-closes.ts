export async function scenario7(suiteContext: {
  suiteWindowsFrom: typeof import("./interface.js").suiteWindowsFrom;
  native: typeof import("./interface.js").native;
  check: typeof import("./interface.js").check;
}) {
  const { native, check } = suiteContext;

  suiteContext.suiteWindowsFrom = Date.now();
  const opened = (await native.request("activity", {
    operation: "open_settings",
    page: "blocked",
  })) as { visible: boolean; page: string };
  check(
    "open_settings shows the Blocked page",
    opened.visible === true && opened.page === "blocked",
    opened,
  );
  const closed = (await native.request("activity", {
    operation: "close_settings",
  })) as { visible: boolean };
  check("close_settings closes it", closed.visible === false, closed);
}
