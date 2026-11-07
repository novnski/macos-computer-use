import type { Input } from "./rust-document-types";
// Executed inside the selected isolated world; never returns a DOM object.
export function rustDocumentInspect(
  input: Input,
  node: Element,
  tools: { role: (node: Element) => string; name: (node: Element) => string },
) {
  const value = input.args?.[0];
  const secure = (element: Element) =>
    element.matches(
      "input[type=password],input[autocomplete=current-password],input[autocomplete=new-password]",
    );
  if (
    secure(node) &&
    ![
      "boundingBox",
      "isVisible",
      "isHidden",
      "isEnabled",
      "isDisabled",
      "isEditable",
    ].includes(input.method ?? "")
  )
    throw new Error("secure_field");
  const disabled =
    node.matches(":disabled") || node.getAttribute("aria-disabled") === "true";
  const rendered = () => {
    const box = node.getBoundingClientRect(),
      style = getComputedStyle(node);
    return (
      box.width > 0 &&
      box.height > 0 &&
      style.display !== "none" &&
      style.visibility !== "hidden"
    );
  };
  const methods: Record<string, () => unknown> = {
    isVisible: rendered,
    isHidden: () => !rendered(),
    ariaSnapshot: () => {
      // Bounded YAML subset of Playwright's format. Secure fields never expose a value.
      let budget = 3000;
      const lines: string[] = [];
      const clean = (text: string) => text.replace(/\s+/g, " ").trim();
      const quote = (text: string) => JSON.stringify(clean(text).slice(0, 240));
      const visit = (element: Element, depth: number) => {
        if (budget <= 0 || depth > 64) return;
        const style = getComputedStyle(element);
        if (
          /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(element.tagName) ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          element.getAttribute("aria-hidden") === "true"
        )
          return;
        const role = tools.role(element),
          named = role !== "control",
          label = named ? clean(tools.name(element)) : "";
        if (named) {
          budget--;
          const state = [
            /^H[1-6]$/.test(element.tagName)
              ? `[level=${element.tagName[1]}]`
              : "",
            (element as HTMLInputElement).checked === true ? "[checked]" : "",
            element.matches(":disabled") ? "[disabled]" : "",
          ].filter(Boolean);
          const value =
            !secure(element) &&
            (element instanceof HTMLInputElement ||
              element instanceof HTMLTextAreaElement) &&
            !["checkbox", "radio"].includes(element.type) &&
            element.value
              ? `: ${quote(element.value)}`
              : "";
          lines.push(
            `${"  ".repeat(depth)}- ${[role, label ? quote(label) : "", ...state].filter(Boolean).join(" ")}${value}`,
          );
        }
        const next = named ? depth + 1 : depth;
        for (const child of (element.shadowRoot ?? element).childNodes) {
          if (child instanceof Element) visit(child, next);
          else if (child.nodeType === Node.TEXT_NODE) {
            const text = clean(child.textContent ?? "");
            if (text && text !== label && budget > 0) {
              budget--;
              lines.push(`${"  ".repeat(next)}- text: ${quote(text)}`);
            }
          }
        }
      };
      visit(node, 0);
      if (budget <= 0) lines.push("- text: [truncated]");
      return lines.join("\n");
    },
    fileInput: () => {
      if (!(node instanceof HTMLInputElement) || node.type !== "file")
        throw new Error("not_file_input");
      return { multiple: node.multiple, disabled: node.disabled };
    },
    textContent: () => node.textContent,
    innerText: () => (node as HTMLElement).innerText,
    innerHTML: () => {
      if (
        node.querySelector(
          "input[type=password],input[autocomplete=current-password],input[autocomplete=new-password]",
        )
      )
        throw new Error("secure_field");
      return node.innerHTML;
    },
    inputValue: () => {
      if (
        !(
          node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement ||
          node instanceof HTMLSelectElement
        )
      )
        throw new Error("element_not_editable");
      return node.value;
    },
    getAttribute: () => {
      if (typeof value !== "string" || value.length > 200)
        throw new Error("invalid_input");
      return node.getAttribute(value);
    },
    isEnabled: () => !disabled,
    isDisabled: () => disabled,
    isChecked: () =>
      node instanceof HTMLInputElement
        ? node.checked
        : node.getAttribute("aria-checked") === "true",
    isEditable: () =>
      !disabled &&
      (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
        ? !node.readOnly
        : (node as HTMLElement).isContentEditable),
    boundingBox: () => {
      const r = node.getBoundingClientRect();
      return r.width && r.height
        ? { x: r.x, y: r.y, width: r.width, height: r.height }
        : null;
    },
  };
  const method = methods[input.method ?? ""];
  if (!method) throw new Error("unsupported_api");
  const result = method();
  if (JSON.stringify(result)?.length > 500000) throw new Error("output_limit");
  return { ok: true, data: { value: result } };
}

export function rustDocumentPointInfo(input: Input) {
  const point = input.point;
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
    throw new Error("invalid_coordinates");
  const include =
    (input.args?.[0] as { includeNonInteractable?: boolean } | undefined)
      ?.includeNonInteractable === true;
  const elements = document.elementsFromPoint(point.x, point.y);
  return elements
    .filter(
      (node) =>
        !node.hasAttribute("data-macos-computer-use-probe") &&
        (include ||
          node.matches(
            "a,button,input,textarea,select,summary,[role],[contenteditable=true],[tabindex]",
          )),
    )
    .slice(0, 100)
    .map((node) => {
      const tagName = node.tagName.toLowerCase(),
        testId = node.getAttribute("data-testid"),
        box = node.getBoundingClientRect();
      const secure =
        node instanceof HTMLInputElement &&
        (node.type === "password" ||
          /(?:current|new)-password/i.test(node.autocomplete));
      const text = secure
        ? "[secure]"
        : node instanceof HTMLInputElement ||
            node instanceof HTMLTextAreaElement
          ? node.value
          : (node.textContent ?? "").trim().slice(0, 240);
      const ariaName =
        node.getAttribute("aria-label") ||
        (node as HTMLInputElement).labels?.[0]?.textContent?.trim() ||
        node.textContent?.trim().slice(0, 160) ||
        null;
      const candidates = [
        ...(testId ? [`[data-testid=${JSON.stringify(testId)}]`] : []),
        ...(node.id ? [`#${CSS.escape(node.id)}`] : []),
        ...(node.getAttribute("aria-label")
          ? [`${tagName}[aria-label=${JSON.stringify(ariaName)}]`]
          : []),
        tagName,
      ];
      return {
        tagName,
        role:
          node.getAttribute("role") ||
          (
            {
              button: "button",
              a: "link",
              textarea: "textbox",
              select: "combobox",
              input: "textbox",
            } as Record<string, string>
          )[tagName] ||
          null,
        ariaName,
        testId,
        visibleText: text,
        preview: `<${tagName}${node.id ? ` id=${JSON.stringify(node.id)}` : ""}> ${text}`,
        boundingBox: {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
        },
        selector: { primary: candidates[0], candidates },
      };
    });
}
