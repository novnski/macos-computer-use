export async function scenario5(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  find: typeof import("./ax-actions.js").find;
  refused: typeof import("./ax-actions.js").refused;
}) {
  const { observe, find, refused } = suiteContext;

  const o = await observe();
  const field = find(o, (item) => item.role === "AXTextField", "field");
  return refused(
    "macos_scroll_to",
    {
      observationId: o.observationId,
      elementId: field.elementId,
      mode: "position",
      vertical: 0.5,
    },
    "not_scrollable",
  );
}
