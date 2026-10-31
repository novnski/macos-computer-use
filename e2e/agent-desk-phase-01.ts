export async function phase1(suiteContext: {
  call: typeof import("./agent-desk.js").call;
  workerPid: typeof import("./agent-desk.js").workerPid;
  outcome: typeof import("./agent-desk.js").outcome;
}) {
  const { call } = suiteContext;

  const permissions = await call("macos_permissions");
  suiteContext.workerPid = Number(permissions.data.pid);
  if (permissions.data.accessibility !== true) {
    suiteContext.outcome = "blocked";
    throw new Error(
      "Accessibility permission missing for the isolated worker; UI verification blocked",
    );
  }
  const screenRecording = permissions.data.screenRecording === true;
  return { screenRecording };
}
