export async function phase3(suiteContext: {
  outcome: typeof import("./agent-desk.js").outcome;
  checks: typeof import("./agent-desk.js").checks;
}) {
  const { checks } = suiteContext;

  suiteContext.outcome = checks.some((c) => c.status === "fail")
    ? "failed"
    : "passed";
}
