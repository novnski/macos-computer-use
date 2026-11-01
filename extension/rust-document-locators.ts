export type TextPattern = string | { source: string; flags: string };
export type Selector = {
  kind: string;
  value: TextPattern;
  name?: TextPattern;
  exact?: boolean;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean;
  level?: number;
  includeHidden?: boolean;
};
export type LocatorPlan = {
  kind: "selector" | "chain" | "filter" | "nth" | "and" | "or";
  selector?: Selector;
  base?: LocatorPlan;
  other?: LocatorPlan;
  index?: number;
  hasText?: TextPattern;
  hasNotText?: TextPattern;
  has?: LocatorPlan;
  hasNot?: LocatorPlan;
  visible?: boolean;
};
export type LocatorTools = {
  role: (node: Element) => string;
  name: (node: Element) => string;
  visible: (node: Element) => boolean;
};
// Serialized into the selected isolated world. All traversal is bounded and shadow-aware.
export function rustLocatorNodes(
  plan: LocatorPlan,
  tools: LocatorTools,
  root: Document | ShadowRoot | Element = document,
): Element[] {
  let visited = 0;
  const text = (value: string) => value.replace(/\s+/g, " ").trim();
  const match = (
    actual: string,
    expected: TextPattern,
    exact = false,
  ): boolean => {
    if (typeof expected === "string")
      return exact
        ? text(actual) === text(expected)
        : text(actual).toLowerCase().includes(text(expected).toLowerCase());
    if (
      !expected ||
      typeof expected.source !== "string" ||
      expected.source.length > 2000 ||
      typeof expected.flags !== "string" ||
      !/^[imsu]*$/.test(expected.flags)
    )
      throw new Error("invalid_selector");
    return new RegExp(expected.source, expected.flags).test(actual);
  };
  const descendants = (scope: Document | ShadowRoot | Element): Element[] => {
    const found: Element[] = [];
    const walk = (parent: Document | ShadowRoot | Element) => {
      for (const node of parent.children) {
        if (++visited > 20000) throw new Error("locator_incomplete");
        found.push(node);
        if (node.shadowRoot) walk(node.shadowRoot);
        walk(node);
      }
    };
    walk(scope);
    return found;
  };
  const select = (scope: Document | ShadowRoot | Element, query: Selector) => {
    if (
      !query ||
      ![
        "css",
        "role",
        "label",
        "placeholder",
        "testId",
        "text",
        "alt",
        "title",
        "xpath",
      ].includes(query.kind)
    )
      throw new Error("invalid_selector");
    if (query.kind === "xpath") {
      if (typeof query.value !== "string") throw new Error("invalid_selector");
      const result = document.evaluate(
        query.value,
        scope,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      );
      if (result.snapshotLength > 1000) throw new Error("locator_incomplete");
      return Array.from({ length: result.snapshotLength }, (_, index) =>
        result.snapshotItem(index),
      ).filter((node): node is Element => node instanceof Element);
    }
    const nodes = descendants(scope);
    return nodes.filter((node) => {
      switch (query.kind) {
        case "css": {
          if (typeof query.value !== "string" || query.value.length > 2000)
            throw new Error("invalid_selector");
          const visible = query.value.includes(":visible");
          const css = query.value.replace(/:visible\b/g, "") || "*";
          return node.matches(css) && (!visible || tools.visible(node));
        }
        case "role": {
          if (
            tools.role(node) !== query.value ||
            (!query.includeHidden &&
              (node.closest('[aria-hidden="true"]') !== null ||
                !node.getBoundingClientRect().width ||
                !node.getBoundingClientRect().height ||
                getComputedStyle(node).visibility === "hidden"))
          )
            return false;
          if (
            query.name !== undefined &&
            !match(tools.name(node), query.name, query.exact)
          )
            return false;
          for (const key of [
            "checked",
            "disabled",
            "expanded",
            "selected",
            "pressed",
          ] as const) {
            if (query[key] === undefined) continue;
            const actual =
              key === "disabled"
                ? node.matches(":disabled") ||
                  node.getAttribute("aria-disabled") === "true"
                : key === "checked" && node instanceof HTMLInputElement
                  ? node.checked
                  : key === "selected" && node instanceof HTMLOptionElement
                    ? node.selected
                    : node.getAttribute(`aria-${key}`) === "true";
            if (actual !== query[key]) return false;
          }
          return (
            query.level === undefined ||
            Number(
              node.getAttribute("aria-level") ||
                node.tagName.match(/^H(\d)$/)?.[1],
            ) === query.level
          );
        }
        case "label":
          return (
            node.matches(
              "input,textarea,select,[contenteditable=true],[role=textbox],[role=combobox]",
            ) && match(tools.name(node), query.value, query.exact)
          );
        case "placeholder":
          return (
            node.hasAttribute("placeholder") &&
            match(
              node.getAttribute("placeholder") ?? "",
              query.value,
              query.exact,
            )
          );
        case "testId":
          return node.getAttribute("data-testid") === query.value;
        case "alt":
          return (
            node.hasAttribute("alt") &&
            match(node.getAttribute("alt") ?? "", query.value, query.exact)
          );
        case "title":
          return (
            node.hasAttribute("title") &&
            match(node.getAttribute("title") ?? "", query.value, query.exact)
          );
        case "text": {
          const content =
            node instanceof HTMLInputElement &&
            ["button", "submit"].includes(node.type)
              ? node.value
              : (node.textContent ?? "");
          return (
            !node.matches("script,style,noscript,head") &&
            match(content, query.value, query.exact) &&
            !Array.from(node.children).some((child) =>
              match(child.textContent ?? "", query.value, query.exact),
            )
          );
        }
        default:
          return false;
      }
    });
  };
  const resolve = (
    query: LocatorPlan,
    scope: Document | ShadowRoot | Element,
    depth: number,
  ): Element[] => {
    if (!query || typeof query !== "object" || depth > 24)
      throw new Error("invalid_selector");
    if (query.kind === "selector")
      return select(scope, query.selector as Selector);
    const base = resolve(query.base as LocatorPlan, scope, depth + 1);
    if (query.kind === "chain")
      return [
        ...new Set(
          base.flatMap((node) => select(node, query.selector as Selector)),
        ),
      ];
    if (query.kind === "nth") {
      if (!Number.isInteger(query.index)) throw new Error("invalid_selector");
      const index =
        Number(query.index) < 0
          ? base.length + Number(query.index)
          : Number(query.index);
      return base[index] ? [base[index]] : [];
    }
    if (query.kind === "filter")
      return base.filter(
        (node) =>
          (query.hasText === undefined ||
            match(node.textContent ?? "", query.hasText)) &&
          (query.hasNotText === undefined ||
            !match(node.textContent ?? "", query.hasNotText)) &&
          (query.visible === undefined ||
            tools.visible(node) === query.visible) &&
          (!query.has || resolve(query.has, node, depth + 1).length > 0) &&
          (!query.hasNot ||
            resolve(query.hasNot, node, depth + 1).length === 0),
      );
    const other = resolve(query.other as LocatorPlan, scope, depth + 1);
    if (query.kind === "and")
      return base.filter((node) => other.includes(node));
    if (query.kind === "or") return [...new Set([...base, ...other])];
    throw new Error("invalid_selector");
  };
  return resolve(plan, root, 0);
}
