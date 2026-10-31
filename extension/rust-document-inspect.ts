import type { Input } from "./rust-document-types";
// Executed inside the selected isolated world; never returns a DOM object.
export function rustDocumentInspect(input: Input, node: Element) {
  const value = input.args?.[0];
  const secure = (element: Element) =>
    element.matches(
      "input[type=password],input[autocomplete=current-password],input[autocomplete=new-password]",
    );
  if (secure(node)) throw new Error("secure_field");
  const disabled =
    node.matches(":disabled") || node.getAttribute("aria-disabled") === "true";
  const methods: Record<string, () => unknown> = {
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
