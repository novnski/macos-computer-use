/**
 * Rust observe now follows the production MCP result: compact text in `content` and the complete
 * typed observation in `structuredContent.data`. The action suites predate that contract and use
 * engine-internal `id`/`frame` names in their local scenario types, so this test-only adapter keeps
 * those names at the suite boundary. `rust-observe` itself asserts the canonical wire names and
 * rejects the old aliases.
 */
export function rustObservation<T>(result: { structuredContent?: unknown }): T {
  const output = result.structuredContent as
    | { ok?: boolean; data?: Record<string, unknown> }
    | undefined;
  if (output?.ok !== true || !output.data) {
    throw new Error(
      "Rust observe returned no successful structuredContent.data",
    );
  }
  const data = output.data;
  const elements = Array.isArray(data.elements)
    ? data.elements.map((value) => {
        const element = value as Record<string, unknown>;
        return {
          ...element,
          id: element.elementId,
          parentId: element.parent,
          frame: element.bounds,
          text: element.role === "AXStaticText" ? element.value : element.text,
        };
      })
    : data.elements;
  return {
    ...data,
    elements,
    expiresInMs:
      typeof data.expiresInMs === "number"
        ? data.expiresInMs
        : typeof data.expiresInSeconds === "number"
          ? data.expiresInSeconds * 1_000
          : undefined,
  } as T;
}
