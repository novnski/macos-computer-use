import type { Input, Rect, World } from "./rust-document-types";

// Serialized beside the operation; no runtime imports.
export function rustDocumentTools(input: Input, world: World) {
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
      if (input.legacyRead && rule.origin === "legacy") continue;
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
  const rect = (node: Element): Rect => {
    const r = node.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const rendered = (node: Element) => {
    const box = rect(node),
      style = getComputedStyle(node);
    return (
      box.width > 0 &&
      box.height > 0 &&
      style.visibility !== "hidden" &&
      style.display !== "none" &&
      !node.closest('[aria-hidden="true"]')
    );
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
          (input.capture?.fullPage || input.capture?.clip
            ? rect(element).width > 0 &&
              rect(element).height > 0 &&
              getComputedStyle(element).visibility !== "hidden" &&
              getComputedStyle(element).display !== "none"
            : visible(element)) &&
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
    const origin =
      input.capture?.clip ??
      (input.capture?.fullPage
        ? {
            x: 0,
            y: 0,
            width: Math.max(
              document.documentElement.scrollWidth,
              document.body?.scrollWidth ?? 0,
              innerWidth,
            ),
            height: Math.max(
              document.documentElement.scrollHeight,
              document.body?.scrollHeight ?? 0,
              innerHeight,
            ),
          }
        : { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight });
    if (
      !Number.isFinite(origin.x) ||
      !Number.isFinite(origin.y) ||
      !Number.isFinite(origin.width) ||
      !Number.isFinite(origin.height) ||
      origin.x < 0 ||
      origin.y < 0 ||
      origin.width <= 0 ||
      origin.height <= 0 ||
      origin.width * devicePixelRatio > 8192 ||
      origin.height * devicePixelRatio > 8192 ||
      origin.width * origin.height * devicePixelRatio ** 2 > 16777216
    )
      truncated = true;
    return {
      captureX: origin.x,
      captureY: origin.y,
      documentId: world.documentId,
      url: location.href,
      width: origin.width,
      height: origin.height,
      pixelRatio: devicePixelRatio,
      scrollX,
      scrollY,
      masks: masks.map((mask) => ({
        ...mask,
        x: mask.x + scrollX - origin.x,
        y: mask.y + scrollY - origin.y,
      })),
      truncated,
    };
  };
  const privacy = () => {
    const roots: (Document | ShadowRoot)[] = [document];
    let seen = 0;
    for (let index = 0; index < roots.length; index++) {
      for (const node of roots[index].querySelectorAll("*")) {
        if (++seen > 20000) return "evaluation_privacy_incomplete";
        if (
          node.tagName === "INPUT" &&
          (node.getAttribute("type")?.toLowerCase() === "password" ||
            /(?:current|new)-password/i.test(
              node.getAttribute("autocomplete") ?? "",
            ))
        )
          return "secure_field";
        if (node.shadowRoot) roots.push(node.shadowRoot);
        if (node.matches("iframe,frame,object,embed")) {
          const destination =
            node.getAttribute("src") || node.getAttribute("data");
          if (destination) {
            const blocked = allowed(destination);
            if (blocked) return blocked;
          }
          try {
            const child = (node as HTMLIFrameElement).contentDocument;
            if (child) roots.push(child);
          } catch {}
        }
        if (roots.length > 100) return "evaluation_privacy_incomplete";
      }
    }
    return undefined;
  };
  return {
    privacy,
    clip,
    failure,
    allowed,
    rect,
    visible,
    rendered,
    secure,
    role,
    name,
    actionable,
    geometry,
  };
}
