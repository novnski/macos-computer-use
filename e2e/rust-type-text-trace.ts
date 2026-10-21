// Check the type-text span itself, not unrelated successes from observe or other tools.
type Span = { event?: string; fields?: Record<string, unknown> };

function requireTrue(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function assertTypeTextTrace(traceText: string): number {
  const traces = traceText
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Span);
  const terminal = traces.filter(
    (event) =>
      event.event === "span_end" &&
      event.fields?.operation === "mcp.rust_type_text",
  );
  for (const outcome of ["success", "refused", "unknown"]) {
    requireTrue(
      terminal.some((event) => event.fields?.outcome === outcome),
      `missing ${outcome} type-text terminal trace`,
    );
  }
  const unverified = terminal.filter(
    (event) => event.fields?.errorCode === "rust_type_text_unverified",
  );
  requireTrue(
    unverified.length >= 3 &&
      unverified.every((event) => event.fields?.outcome === "unknown"),
    "unverified type-text writes were not classified unknown",
  );
  return traces.length;
}
