import type { Input, Rect } from "./rust-document-types";
// Serialized into the selected world after reference, policy and occlusion validation.
export function rustDocumentAction(input: Input, node: Element, box: Rect) {
  const failure = (code: string) => ({
    ok: false,
    error: { code, delivery: "not_delivered" },
  });
  try {
    if (input.operation === "scroll_by") {
      const point = input.args?.[0] as { x: number; y: number } | undefined;
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
        return failure("invalid_input");
      node.scrollBy(point.x, point.y);
    } else if (input.operation === "blur") {
      if (!(node instanceof HTMLElement)) return failure("unsupported_element");
      node.blur();
    } else if (input.operation === "click") {
      if (!(node instanceof HTMLElement)) return failure("unsupported_element");
      node.focus({ preventScroll: true });
      node.click();
    } else if (input.operation === "select_text") {
      if (
        !(
          node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement
        ) ||
        typeof input.text !== "string"
      )
        return failure("element_not_editable");
      const config = (input.args?.[0] ?? {}) as {
        prefix?: string;
        suffix?: string;
        selectionType?: string;
      };
      const search = (config.prefix ?? "") + input.text + (config.suffix ?? "");
      const at = node.value.indexOf(search);
      if (at < 0 || node.value.indexOf(search, at + 1) >= 0)
        return failure("text_missing_or_ambiguous");
      const start = at + (config.prefix ?? "").length,
        end = start + input.text.length;
      node.focus();
      node.setSelectionRange(
        config.selectionType === "cursor_after" ? end : start,
        config.selectionType === "cursor_before" ? start : end,
      );
    } else if (input.operation === "paste_html") {
      if (
        !(node instanceof HTMLElement) ||
        !node.isContentEditable ||
        typeof input.text !== "string"
      )
        return failure("element_not_editable");
      node.focus();
      if (!document.execCommand("insertHTML", false, input.text))
        return failure("paste_failed");
    } else if (input.operation === "dispatch") {
      if (
        typeof input.text !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9:_-]{0,79}$/.test(input.text)
      )
        return failure("invalid_input");
      const init = (input.args?.[0] ?? {}) as EventInit;
      const Ctor =
        /^(?:click|dblclick|mousedown|mouseup|mousemove|contextmenu)$/.test(
          input.text,
        )
          ? MouseEvent
          : /^key/.test(input.text)
            ? KeyboardEvent
            : Event;
      node.dispatchEvent(
        new Ctor(input.text, { bubbles: true, cancelable: true, ...init }),
      );
    } else if (input.operation === "fill" || input.operation === "type") {
      if (node instanceof HTMLElement && node.isContentEditable) {
        node.focus();
        if (input.operation === "fill") {
          node.textContent = input.text ?? "";
          node.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
              data: input.text,
            }),
          );
        } else document.execCommand("insertText", false, input.text ?? "");
        return {
          ok: true,
          data: {
            delivery: "delivered_unverified",
            requiresObservation: true,
            target: box,
          },
        };
      }
      if (
        !(node instanceof HTMLInputElement) &&
        !(node instanceof HTMLTextAreaElement)
      )
        return failure("unsupported_element");
      if (
        node.readOnly ||
        (node instanceof HTMLInputElement &&
          [
            "file",
            "checkbox",
            "radio",
            "button",
            "submit",
            "reset",
            "image",
            "hidden",
          ].includes(node.type))
      )
        return failure("element_not_editable");
      const value =
        input.operation === "fill"
          ? (input.text as string)
          : node.value.slice(0, node.selectionStart ?? node.value.length) +
            (input.text as string) +
            node.value.slice(node.selectionEnd ?? node.value.length);
      const setter = Object.getOwnPropertyDescriptor(
        node instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      if (!setter) return failure("unsupported_element");
      node.focus({ preventScroll: true });
      setter.call(node, value);
      node.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: input.text,
        }),
      );
      node.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (input.operation === "select") {
      if (!(node instanceof HTMLSelectElement))
        return failure("unsupported_element");
      const values = input.args?.[0] ?? input.text;
      const choices = Array.isArray(values) ? values : [values];
      const selected = choices.map((choice) =>
        Array.from(node.options).find((option, index) =>
          typeof choice === "string"
            ? option.value === choice
            : choice &&
              typeof choice === "object" &&
              ((choice as { value?: string }).value !== undefined
                ? option.value === (choice as { value: string }).value
                : (choice as { label?: string }).label !== undefined
                  ? option.label === (choice as { label: string }).label
                  : index === (choice as { index: number }).index),
        ),
      );
      if (
        selected.some(
          (option) =>
            !option ||
            option.disabled ||
            (option.parentElement instanceof HTMLOptGroupElement &&
              option.parentElement.disabled),
        ) ||
        (!node.multiple && choices.length > 1)
      )
        return failure("option_not_found");
      for (const option of node.options)
        option.selected = selected.includes(option);
      node.dispatchEvent(new Event("input", { bubbles: true }));
      node.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (input.operation === "check" || input.operation === "uncheck") {
      if (
        !(node instanceof HTMLInputElement) ||
        !["checkbox", "radio"].includes(node.type)
      )
        return failure("unsupported_element");
      if (node.type === "radio" && input.operation === "uncheck")
        return failure("unsupported_radio_uncheck");
      if (node.checked !== (input.operation === "check")) node.click();
    } else if (input.operation === "focus") {
      if (!(node instanceof HTMLElement)) return failure("unsupported_element");
      node.focus({ preventScroll: true });
    } else
      node.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "instant",
      });
    return {
      ok: true,
      data: {
        delivery: "delivered_unverified",
        requiresObservation: true,
        target: box,
      },
    };
  } catch {
    return {
      ok: false,
      error: { code: "browser_action_failed", delivery: "unknown" },
    };
  }
}
