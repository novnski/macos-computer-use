export async function scenario42(suiteContext: {
  refused: typeof import("./native-actions.js").refused;
  workerPid: typeof import("./native-actions.js").workerPid;
}) {
  const { refused, workerPid } = suiteContext;

  const dock = await refused(
    "macos_quit_app",
    { app: "com.apple.dock" },
    "app_protected",
  );
  const finder = await refused(
    "macos_quit_app",
    { app: "com.apple.finder" },
    "app_protected",
  );
  // The worker's own process is refused for every tool (resolve: invalid_target) before the
  // quit-specific checks; cannot_quit_self covers other worker instances and the agent's host.
  const self = await refused(
    "macos_quit_app",
    { app: String(await workerPid()) },
    "invalid_target",
  );
  return { dock: dock?.code, finder: finder?.code, self: self?.code };
}
