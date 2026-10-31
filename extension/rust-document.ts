type Rule = {
  host: string;
  port: number | null;
  path: string;
  subdomains: boolean;
  wwwAlias: boolean;
};
type Input = {
  operation: string;
  task: string;
  ref?: string;
  text?: string;
  limit?: number;
  rules: Rule[];
  selector?: { kind: string; value: string; name?: string; exact?: boolean };
};
type Rect = { x: number; y: number; width: number; height: number };
type Entry = { node: Element; role: string; name: string; href?: string };
type Snapshot = {
  id: string;
  at: number;
  url: string;
  inputGeneration: number;
  acknowledged: boolean;
  entries: Map<string, Entry>;
};
type World = {
  documentId: string;
  snapshots: Map<string, Snapshot>;
  inputGeneration: number;
  lastInput: number;
};

// Serialized into a named isolated CDP world. Keep every runtime dependency inside this function.
export function rustDocumentOperation(input: Input) {
  const scope = globalThis as typeof globalThis & { __mcuRustDocument?: World };
  const nonce = () =>
    Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
      value.toString(16),
    ).join("");
  if (!scope.__mcuRustDocument) {
    const world: World = {
      documentId: nonce(),
      snapshots: new Map(),
      inputGeneration: 0,
      lastInput: Number.NEGATIVE_INFINITY,
    };
    scope.__mcuRustDocument = world;
    addEventListener("pagehide", () => world.snapshots.clear());
    addEventListener("pageshow", () => {
      world.documentId = nonce();
      world.snapshots.clear();
    });
    for (const kind of ["pointerdown", "keydown", "beforeinput", "wheel"])
      addEventListener(
        kind,
        (event) => {
          if (event.isTrusted) {
            world.inputGeneration++;
            world.lastInput = performance.now();
          }
        },
        { capture: true, passive: true },
      );
  }
  const world = scope.__mcuRustDocument;
  const clip = (text: string, length = 240) =>
    text.replace(/\s+/g, " ").trim().slice(0, length);
  const failure = (code: string) => ({
    ok: false,
    error: { code, delivery: "not_delivered" },
  });
  const allowed = (destination: string) => {
    let url: URL;
    try {
      url = new URL(destination, location.href);
    } catch {
      return "invalid_browser_url";
    }
    if (url.href === "about:blank") return undefined;
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return "unsupported_browser_url";
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    for (const rule of input.rules) {
      if (
        (host === rule.host ||
          (rule.subdomains && host.endsWith(`.${rule.host}`)) ||
          (rule.wwwAlias && host === `www.${rule.host}`)) &&
        (rule.port === null || rule.port === port) &&
        (!rule.path ||
          url.pathname === rule.path ||
          url.pathname.startsWith(`${rule.path}/`))
      )
        return "site_blocked_by_user";
    }
    return undefined;
  };
  if (!Array.isArray(input.rules)) return failure("browser_policy_invalid");
  const blocked = allowed(location.href);
  if (blocked) return failure(blocked);
  const rect = (node: Element): Rect => {
    const r = node.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const visible = (node: Element) => {
    const box = rect(node),
      style = getComputedStyle(node);
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.x < innerWidth &&
      box.y < innerHeight &&
      box.x + box.width > 0 &&
      box.y + box.height > 0 &&
      style.visibility !== "hidden" &&
      style.display !== "none"
    );
  };
  const secure = (node: Element) =>
    node instanceof HTMLInputElement &&
    (node.type === "password" ||
      /(?:current|new)-password/i.test(node.autocomplete));
  const role = (node: Element) =>
    node.getAttribute("role") ||
    (node instanceof HTMLButtonElement
      ? "button"
      : node instanceof HTMLAnchorElement
        ? "link"
        : node instanceof HTMLTextAreaElement
          ? "textbox"
          : node instanceof HTMLSelectElement
            ? "combobox"
            : node instanceof HTMLInputElement
              ? (
                  {
                    checkbox: "checkbox",
                    radio: "radio",
                    range: "slider",
                    button: "button",
                    submit: "button",
                    search: "searchbox",
                  } as Record<string, string>
                )[node.type] || "textbox"
              : node.hasAttribute("contenteditable")
                ? "textbox"
                : ((
                    {
                      H1: "heading",
                      H2: "heading",
                      H3: "heading",
                      H4: "heading",
                      IMG: "img",
                      UL: "list",
                      OL: "list",
                      LI: "listitem",
                      TABLE: "table",
                      TR: "row",
                      TD: "cell",
                      TH: "columnheader",
                      OPTION: "option",
                    } as Record<string, string>
                  )[node.tagName] ?? "control"));
  const name = (node: Element) => {
    const labelled = node
      .getAttribute("aria-labelledby")
      ?.split(/\s+/)
      .slice(0, 8)
      .map((id) =>
        node.getRootNode() instanceof Document
          ? (document.getElementById(id)?.textContent ?? "")
          : "",
      )
      .join(" ");
    const labels =
      node instanceof HTMLInputElement ||
      node instanceof HTMLTextAreaElement ||
      node instanceof HTMLSelectElement
        ? Array.from(node.labels ?? [])
            .map((label) => label.textContent ?? "")
            .join(" ")
        : "";
    return clip(
      node.getAttribute("aria-label") ||
        labelled ||
        labels ||
        node.getAttribute("placeholder") ||
        node.getAttribute("title") ||
        (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
          ? ""
          : (node.textContent ?? "")),
    );
  };
  const actionable = (node: Element) =>
    node.matches(
      "button,a[href],input:not([type=hidden]),textarea,select,[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[tabindex]:not([tabindex='-1'])",
    );
  const geometry = () => {
    const masks: Rect[] = [];
    const roots: (Document | ShadowRoot)[] = [document];
    let seen = 0,
      truncated = false;
    for (let root = 0; root < roots.length; root++) {
      const walker = document.createTreeWalker(
        roots[root],
        NodeFilter.SHOW_ELEMENT,
      );
      let node = walker.nextNode();
      while (node) {
        if (++seen > 5000) {
          truncated = true;
          break;
        }
        const element = node as Element;
        if (element.shadowRoot && roots.length < 64)
          roots.push(element.shadowRoot);
        if (
          visible(element) &&
          (secure(element) || element.matches("iframe,frame,object,embed"))
        )
          masks.push(rect(element));
        node = walker.nextNode();
      }
      if (truncated) break;
    }
    const viewport = visualViewport;
    if (
      viewport &&
      (viewport.scale !== 1 ||
        viewport.offsetLeft !== 0 ||
        viewport.offsetTop !== 0)
    )
      truncated = true;
    return {
      documentId: world.documentId,
      url: location.href,
      width: innerWidth,
      height: innerHeight,
      pixelRatio: devicePixelRatio,
      scrollX,
      scrollY,
      masks,
      truncated,
    };
  };
  if (input.operation === "geometry") return { ok: true, data: geometry() };
  if (input.operation === "forget") {
    world.snapshots.delete(input.task);
    return { ok: true, data: {} };
  }
  const matches = (node: Element) => {
    const query = input.selector;
    if (!query || typeof query.value !== "string" || query.value.length > 2000)
      throw new Error("invalid selector");
    const equal = (actual: string, expected: string) =>
      query.exact === true
        ? actual === expected
        : actual.toLowerCase().includes(expected.toLowerCase());
    switch (query.kind) {
      case "css":
        return node.matches(query.value);
      case "role":
        return (
          role(node) === query.value &&
          (query.name === undefined || equal(name(node), query.name))
        );
      case "label":
        return (
          node.matches(
            "input,textarea,select,[contenteditable=true],[role=textbox],[role=combobox]",
          ) && equal(name(node), query.value)
        );
      case "placeholder":
        return equal(node.getAttribute("placeholder") ?? "", query.value);
      case "testId":
        return node.getAttribute("data-testid") === query.value;
      case "text":
        return (
          equal(clip(node.textContent ?? "", 5000), query.value) &&
          !Array.from(node.children).some((child) =>
            equal(clip(child.textContent ?? "", 5000), query.value),
          )
        );
      default:
        throw new Error("unsupported selector");
    }
  };
  if (input.operation === "snapshot" || input.operation === "query") {
    const limit = Math.min(1000, Math.max(1, input.limit ?? 200));
    const snapshot: Snapshot = {
      id: nonce(),
      at: performance.now(),
      url: location.href,
      inputGeneration: world.inputGeneration,
      acknowledged: performance.now() - world.lastInput >= 750,
      entries: new Map(),
    };
    const elements: Record<string, unknown>[] = [];
    const roots: (Document | ShadowRoot)[] = [document];
    let scanned = 0,
      truncated = false;
    for (let root = 0; root < roots.length; root++) {
      const walker = document.createTreeWalker(
        roots[root],
        NodeFilter.SHOW_ELEMENT,
      );
      let node = walker.nextNode();
      while (node) {
        if (++scanned > 5000 || performance.now() - snapshot.at > 500) {
          truncated = true;
          break;
        }
        const element = node as Element;
        if (element.shadowRoot && roots.length < 64)
          roots.push(element.shadowRoot);
        if (
          input.operation === "query"
            ? matches(element)
            : actionable(element) && visible(element)
        ) {
          if (elements.length >= limit) {
            truncated = true;
            break;
          }
          const ref = `@${snapshot.id}:e${elements.length + 1}`,
            currentRole = role(element),
            currentName = name(element);
          const href =
            element instanceof HTMLAnchorElement ? element.href : undefined;
          snapshot.entries.set(ref, {
            node: element,
            role: currentRole,
            name: currentName,
            href,
          });
          elements.push({
            ref,
            role: currentRole,
            name: currentName,
            secure: secure(element),
            href,
            value: secure(element)
              ? "[REDACTED]"
              : element instanceof HTMLInputElement ||
                  element instanceof HTMLTextAreaElement ||
                  element instanceof HTMLSelectElement
                ? clip(element.value, 500)
                : undefined,
            disabled:
              element.matches(":disabled") ||
              element.getAttribute("aria-disabled") === "true",
            focused: document.activeElement === element,
            bounds: rect(element),
            visible: visible(element),
            text: secure(element)
              ? "[REDACTED]"
              : clip(element.textContent ?? "", 5000),
          });
        }
        node = walker.nextNode();
      }
      if (truncated) break;
    }
    for (const [task, stored] of world.snapshots)
      if (performance.now() - stored.at > 60000) world.snapshots.delete(task);
    if (world.snapshots.size >= 16 && !world.snapshots.has(input.task))
      world.snapshots.delete(world.snapshots.keys().next().value ?? "");
    world.snapshots.set(input.task, snapshot);
    return {
      ok: true,
      data: {
        snapshotId: snapshot.id,
        documentId: world.documentId,
        url: location.href,
        title: clip(document.title),
        elements,
        truncated,
        scanned,
        frameScope: "main-and-open-shadow",
        intervention: {
          requiresObservation: !snapshot.acknowledged,
          quietRemainingMs: Math.max(
            0,
            750 - (performance.now() - world.lastInput),
          ),
        },
      },
    };
  }
  const snapshot = world.snapshots.get(input.task);
  if (
    !snapshot ||
    snapshot.url !== location.href ||
    performance.now() - snapshot.at > 60000
  )
    return failure("stale_ref");
  if (
    snapshot.inputGeneration !== world.inputGeneration ||
    !snapshot.acknowledged
  )
    return failure("user_intervention_requires_observation");
  if (performance.now() - world.lastInput < 750)
    return failure("user_interaction_active");
  const entry =
    typeof input.ref === "string" ? snapshot.entries.get(input.ref) : undefined;
  if (
    !entry ||
    !entry.node.isConnected ||
    entry.role !== role(entry.node) ||
    entry.name !== name(entry.node) ||
    (entry.href !== undefined &&
      (!(entry.node instanceof HTMLAnchorElement) ||
        entry.node.href !== entry.href))
  )
    return failure("stale_ref");
  const node = entry.node;
  if (secure(node)) return failure("secure_field");
  if (input.operation === "click") {
    if (
      node instanceof HTMLAnchorElement &&
      node.target &&
      node.target !== "_self"
    )
      return failure("new_tab_requires_explicit_open");
    const destination =
      node instanceof HTMLAnchorElement
        ? node.href
        : node instanceof HTMLButtonElement && node.type === "submit"
          ? node.formAction || node.form?.action
          : node instanceof HTMLInputElement && node.type === "submit"
            ? node.formAction || node.form?.action
            : undefined;
    if (destination) {
      const blocked = allowed(destination);
      if (blocked) return failure(blocked);
    }
  }
  if (
    !visible(node) ||
    node.matches(":disabled") ||
    node.getAttribute("aria-disabled") === "true"
  )
    return failure("element_not_actionable");
  // A wrapped inline element's union can have an empty centre. Only select
  // an actual visible fragment that still passes the occlusion check.
  let box: Rect | undefined;
  for (const fragment of Array.from(node.getClientRects()).slice(0, 32)) {
    const left = Math.max(0, fragment.left);
    const right = Math.min(innerWidth, fragment.right);
    const top = Math.max(0, fragment.top);
    const bottom = Math.min(innerHeight, fragment.bottom);
    if (right <= left || bottom <= top) continue;
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    let hit = document.elementFromPoint(x, y);
    for (let depth = 0; hit?.shadowRoot && depth < 8; depth++) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (hit && (hit === node || node.contains(hit))) {
      box = { x: left, y: top, width: right - left, height: bottom - top };
      break;
    }
  }
  if (!box) return failure("element_occluded");
  if (
    ![
      "click",
      "fill",
      "type",
      "select",
      "check",
      "uncheck",
      "scroll",
      "focus",
    ].includes(input.operation)
  )
    return failure("unsupported_api");
  if (
    ["fill", "type", "select"].includes(input.operation) &&
    (typeof input.text !== "string" || input.text.length > 32768)
  )
    return failure("invalid_input");
  world.snapshots.delete(input.task);
  try {
    if (input.operation === "click") {
      if (!(node instanceof HTMLElement)) return failure("unsupported_element");
      node.focus({ preventScroll: true });
      node.click();
    } else if (input.operation === "fill" || input.operation === "type") {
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
      if (
        !(node instanceof HTMLSelectElement) ||
        !Array.from(node.options).some(
          (option) =>
            option.value === input.text &&
            !option.disabled &&
            !(
              option.parentElement instanceof HTMLOptGroupElement &&
              option.parentElement.disabled
            ),
        )
      )
        return failure("option_not_found");
      node.value = input.text as string;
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
