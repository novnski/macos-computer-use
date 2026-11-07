import type { rustLocatorNodes } from "./rust-document-locators";
import type { rustDocumentTools } from "./rust-document-tools";
import type { Input, Snapshot, World } from "./rust-document-types";
// Serialized beside the document dispatcher; every dependency is supplied explicitly.
export function rustDocumentSnapshot(
  input: Input,
  world: World,
  tools: ReturnType<typeof rustDocumentTools>,
  resolve: typeof rustLocatorNodes,
  nonce: () => string,
) {
  const { role, name, visible, rendered, actionable, secure, rect, clip } =
    tools;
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
          hitTarget: input.actionability
            ? Array.from(element.getClientRects()).some((fragment) => {
                const left = Math.max(0, fragment.left),
                  right = Math.min(innerWidth, fragment.right),
                  top = Math.max(0, fragment.top),
                  bottom = Math.min(innerHeight, fragment.bottom);
                if (right <= left || bottom <= top) return false;
                const x = (left + right) / 2,
                  y = (top + bottom) / 2;
                let hit = document.elementFromPoint(x, y);
                while (hit?.shadowRoot) {
                  const inner = hit.shadowRoot.elementFromPoint(x, y);
                  if (!inner || inner === hit) break;
                  hit = inner;
                }
                return !!hit && (hit === element || element.contains(hit));
              })
            : undefined,
          editable:
            element instanceof HTMLInputElement ||
            element instanceof HTMLTextAreaElement
              ? !element.readOnly
              : (element as HTMLElement).isContentEditable,
          visible: rendered(element),
          inViewport: visible(element),
          tag: element.tagName.toLowerCase(),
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
