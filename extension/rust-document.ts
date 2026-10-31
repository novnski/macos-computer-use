import type { rustDocumentAction } from "./rust-document-actions";
import type {
  rustDocumentInspect,
  rustDocumentPointInfo,
} from "./rust-document-inspect";
import type { rustLocatorNodes } from "./rust-document-locators";
import type { rustDocumentTools } from "./rust-document-tools";
import type { Input, Rect, Snapshot, World } from "./rust-document-types";

// Serialized into a named isolated CDP world. Keep every runtime dependency inside this function.
export function rustDocumentOperation(
  input: Input,
  tools: typeof rustDocumentTools,
  resolve: typeof rustLocatorNodes,
  inspect: typeof rustDocumentInspect,
  actions: typeof rustDocumentAction,
  pointInfo: typeof rustDocumentPointInfo,
) {
  const scope = globalThis as typeof globalThis & { __mcuRustDocument?: World };
  const nonce = () =>
    Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
      value.toString(16),
    ).join("");
  if (!scope.__mcuRustDocument?.nodeRefs) {
    const world: World = {
      documentId: nonce(),
      nodeRefs: new WeakMap(),
      nextNode: 1,
      snapshots: new Map(),
      inputGeneration: 0,
      lastInput: Number.NEGATIVE_INFINITY,
    };
    scope.__mcuRustDocument = world;
    addEventListener("pagehide", () => world.snapshots.clear());
    addEventListener("pageshow", () => {
      world.documentId = nonce();
      world.nodeRefs = new WeakMap();
      world.nextNode = 1;
      world.snapshots.clear();
    });
    for (const kind of ["pointerdown", "keydown", "beforeinput", "wheel"])
      addEventListener(
        kind,
        (event) => {
          world.expectedInput ??= [];
          const expected = world.expectedInput;
          const current = performance.now();
          while (expected.length && expected[0].until < current)
            expected.shift();
          const index = expected.findIndex(
            (item) =>
              item.kind === event.type &&
              (item.key === undefined ||
                (event instanceof KeyboardEvent && event.key === item.key)) &&
              (item.text === undefined ||
                (event instanceof InputEvent && event.data === item.text)) &&
              (item.x === undefined ||
                (event instanceof MouseEvent &&
                  Math.abs(event.clientX - item.x) < 1 &&
                  Math.abs(event.clientY - (item.y ?? 0)) < 1)) &&
              (item.deltaX === undefined ||
                (event instanceof WheelEvent &&
                  Math.abs(event.deltaX - item.deltaX) < 1 &&
                  Math.abs(event.deltaY - (item.deltaY ?? 0)) < 1)),
          );
          if (index >= 0) {
            expected.splice(index, 1);
            return;
          }
          if (event.isTrusted) {
            world.inputGeneration++;
            world.lastInput = performance.now();
          }
        },
        { capture: true, passive: true },
      );
  }
  const world = scope.__mcuRustDocument;
  const {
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
  } = tools(input, world);
  const blocked = allowed(location.href);
  if (blocked) return failure(blocked);
  if (input.operation === "point_info") {
    try {
      return { ok: true, data: { value: pointInfo(input) } };
    } catch (error) {
      return failure(
        error instanceof Error ? error.message : "browser_read_failed",
      );
    }
  }
  if (input.operation === "probe_overlay") {
    if (input.method === "remove") {
      document
        .querySelector(`[data-macos-computer-use-probe="${input.task}"]`)
        ?.remove();
      return { ok: true, data: {} };
    }
    const entries = pointInfo(input),
      layer = document.createElement("div");
    layer.setAttribute("data-macos-computer-use-probe", input.task);
    Object.assign(layer.style, {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483647",
    });
    for (const [index, entry] of entries.entries()) {
      const label = document.createElement("div"),
        box = entry.boundingBox;
      label.textContent = String(index + 1);
      Object.assign(label.style, {
        position: "absolute",
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
        boxSizing: "border-box",
        border: "2px solid #d600a9",
        color: "#d600a9",
        font: "bold 14px system-ui",
      });
      layer.append(label);
    }
    document.documentElement.append(layer);
    setTimeout(() => layer.remove(), 2000);
    return { ok: true, data: {} };
  }
  if (input.operation === "privacy") {
    const code = privacy();
    return code ? failure(code) : { ok: true, data: {} };
  }
  if (input.operation === "geometry") return { ok: true, data: geometry() };
  if (input.operation === "forget") {
    world.snapshots.delete(input.task);
    return { ok: true, data: {} };
  }
  if (input.operation === "snapshot" || input.operation === "query") {
    const limit = Math.min(1000, Math.max(1, input.limit ?? 200));
    const snapshot: Snapshot = {
      id: nonce(),
      at: performance.now(),
      url: location.href,
      inputGeneration: world.inputGeneration,
      acknowledged: performance.now() - world.lastInput >= 750,
      entries: new Map(world.snapshots.get(input.task)?.entries ?? []),
    };
    const elements: Record<string, unknown>[] = [];
    const selected =
      input.operation === "query"
        ? new Set(
            resolve(
              input.plan ?? { kind: "selector", selector: input.selector },
              { role, name, visible },
            ),
          )
        : undefined;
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
            ? selected?.has(element)
            : (actionable(element) ||
                (input.headings !== false && role(element) === "heading")) &&
              rendered(element)
        ) {
          if (elements.length >= limit) {
            truncated = true;
            break;
          }
          let ref = world.nodeRefs.get(element);
          if (!ref) {
            ref = `@${world.documentId}:e${world.nextNode++}`;
            world.nodeRefs.set(element, ref);
          }
          const currentRole = role(element),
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
            visible: rendered(element),
            inViewport: visible(element),
            actionable: actionable(element),
            placeholder: element.getAttribute("placeholder") ?? undefined,
            description: (
              element.getAttribute("aria-description") ??
              element.getAttribute("title") ??
              ""
            ).slice(0, 240),
            nearby: clip(
              (
                element.closest(
                  "article,li,tr,[role=row],[role=listitem],fieldset,form,section",
                ) as HTMLElement | null
              )?.innerText?.replace(currentName, "") ?? "",
              200,
            ),
            heading: clip(
              element
                .closest("section,article,main")
                ?.querySelector("h1,h2,h3,h4,h5,h6")?.textContent ?? "",
              120,
            ),
            level: Number(
              element.getAttribute("aria-level") ||
                element.tagName.match(/^H(\d)$/)?.[1] ||
                2,
            ),
            states: [
              ...(element.matches(":disabled") ||
              element.getAttribute("aria-disabled") === "true"
                ? ["disabled"]
                : []),
              ...(element.hasAttribute("required") ? ["required"] : []),
              ...(element.hasAttribute("readonly") ? ["readonly"] : []),
              ...(document.activeElement === element ? ["focused"] : []),
              ...(element instanceof HTMLInputElement && element.checked
                ? ["checked"]
                : []),
            ],
            text: secure(element)
              ? "[REDACTED]"
              : clip(element.textContent ?? "", 5000),
          });
        }
        node = walker.nextNode();
      }
      if (truncated) break;
    }
    for (const [ref, entry] of snapshot.entries)
      if (!entry.node.isConnected) snapshot.entries.delete(ref);
    while (snapshot.entries.size > 5000)
      snapshot.entries.delete(snapshot.entries.keys().next().value ?? "");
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
  if (input.operation === "expect_input") {
    if (performance.now() - world.lastInput < 750)
      return failure("user_interaction_active");
    const expected = input.args?.[0] as { kind: string };
    world.expectedInput ??= [];
    world.expectedInput.push({ ...expected, until: performance.now() + 1000 });
    if (world.expectedInput.length > 64)
      world.expectedInput.splice(0, world.expectedInput.length - 64);
    return { ok: true, data: {} };
  }
  if (
    input.operation === "guard" ||
    (input.operation === "media_source" && !input.ref)
  ) {
    if (performance.now() - world.lastInput < 750)
      return failure("user_interaction_active");
    let node: Element | null = document.activeElement;
    while (node?.shadowRoot?.activeElement)
      node = node.shadowRoot.activeElement;
    if (input.point) {
      const { x, y } = input.point;
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        x < 0 ||
        y < 0 ||
        x >= innerWidth ||
        y >= innerHeight
      )
        return failure("invalid_coordinates");
      node = document.elementFromPoint(x, y);
      while (node?.shadowRoot) {
        const inner = node.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === node) break;
        node = inner;
      }
    }
    if (!node) return failure("element_not_found");
    if (secure(node) && !(input.reading && input.kind === "wheel"))
      return failure("secure_field");
    if (node instanceof HTMLIFrameElement || node instanceof HTMLFrameElement) {
      const blocked = allowed(node.src);
      if (blocked) return failure(blocked);
      return { ok: true, data: { frameElement: true } };
    }
    const anchor = node.closest("a[href]") as HTMLAnchorElement | null;
    if (anchor) {
      const blocked = allowed(anchor.href);
      if (blocked) return failure(blocked);
      if (anchor.target && anchor.target !== "_self")
        return failure("new_tab_requires_explicit_open");
    }
    const submit = node.closest(
      "button[type=submit],button:not([type]),input[type=submit]",
    ) as HTMLButtonElement | HTMLInputElement | null;
    const destination = submit?.formAction || submit?.form?.action;
    if (destination) {
      const blocked = allowed(destination);
      if (blocked) return failure(blocked);
    }
    if (input.operation === "media_source") {
      const media = node.closest("img,video,audio,a") as
        | HTMLImageElement
        | HTMLMediaElement
        | HTMLAnchorElement
        | null;
      const url =
        media &&
        ("currentSrc" in media ? media.currentSrc || media.src : media.href);
      if (!url) return failure("media_not_found");
      const blocked = allowed(url);
      if (blocked) return failure(blocked);
      return { ok: true, data: { url } };
    }
    return { ok: true, data: {} };
  }
  const snapshot = world.snapshots.get(input.task);
  if (!snapshot || snapshot.url !== location.href) return failure("stale_ref");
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
    !entry?.node.isConnected ||
    entry.role !== role(entry.node) ||
    (input.expected !== undefined &&
      (input.expected.role !== role(entry.node) ||
        input.expected.name !== name(entry.node))) ||
    entry.name !== name(entry.node) ||
    (entry.href !== undefined &&
      (!(entry.node instanceof HTMLAnchorElement) ||
        entry.node.href !== entry.href))
  )
    return failure("stale_ref");
  const node = entry.node;
  if (
    secure(node) &&
    input.operation !== "scroll" &&
    !(
      input.operation === "inspect" &&
      [
        "boundingBox",
        "isVisible",
        "isHidden",
        "isEnabled",
        "isDisabled",
        "isEditable",
      ].includes(input.method ?? "")
    )
  )
    return failure("secure_field");
  if (input.operation === "media_source") {
    const media = node.closest("img,video,audio,a") as
      | HTMLImageElement
      | HTMLMediaElement
      | HTMLAnchorElement
      | null;
    const url =
      media &&
      ("currentSrc" in media ? media.currentSrc || media.src : media.href);
    if (!url) return failure("media_not_found");
    const blocked = allowed(url);
    if (blocked) return failure(blocked);
    return { ok: true, data: { url } };
  }
  if (input.operation === "inspect") {
    try {
      return inspect(input, node);
    } catch (error) {
      return failure(
        error instanceof Error ? error.message : "browser_read_failed",
      );
    }
  }
  if (input.operation === "scroll") {
    node.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    return {
      ok: true,
      data: { delivery: "delivered_unverified", requiresObservation: true },
    };
  }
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
  if (input.operation === "probe" && input.point) {
    const { x, y } = input.point;
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit || !(hit === node || node.contains(hit)))
      return failure("element_occluded");
  }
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
      "select_text",
      "paste_html",
      "dispatch",
      "probe",
      "scroll_by",
      "blur",
    ].includes(input.operation)
  )
    return failure("unsupported_api");
  if (
    ["fill", "type"].includes(input.operation) &&
    (typeof input.text !== "string" || input.text.length > 32768)
  )
    return failure("invalid_input");
  if (input.operation === "probe") return { ok: true, data: { target: box } };
  const result = actions(input, node, box);
  if (!result.ok && "error" in result && result.error.delivery === "unknown")
    world.snapshots.delete(input.task);
  return result;
}
