// Runs in an isolated world; no caller text is interpolated into executable source.
export function installHook(binding: string) {
  const target = globalThis as unknown as Record<string, unknown>;
  if (target[`${binding}_state`]) return;
  const handler = (event: MouseEvent) => {
    const anchor = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement) as
      | HTMLAnchorElement
      | undefined;
    if (!anchor?.hasAttribute("download")) return;
    const url = new URL(anchor.href);
    const local = url.protocol === "blob:" || url.protocol === "data:";
    if (local) event.preventDefault();
    const notify = target[binding];
    if (typeof notify === "function")
      notify(
        JSON.stringify(
          url.href.length > 65536 || anchor.download.length > 4096
            ? {
                error:
                  "download_link_too_large: Use a Blob URL for large in-memory downloads",
              }
            : { url: url.href, filename: anchor.download, local },
        ),
      );
  };
  target[`${binding}_state`] = { handler };
  addEventListener("click", handler, true);
}

// Detached anchor.click() never reaches a window listener. Temporarily connect only that
// download link in a hidden container, dispatch the real click once, then restore its parent.
// Keep the page's existing click implementation and restore its exact descriptor on cleanup.
export function installDetachedHook(name: string) {
  const target = globalThis as unknown as Record<string, unknown>;
  if (target[`${name}_detached`]) return;
  const prototype = HTMLAnchorElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "click");
  const original = prototype.click;
  const lifecycle = { active: true };
  const wrapper = function (this: HTMLAnchorElement) {
    if (
      !lifecycle.active ||
      this.isConnected ||
      !this.hasAttribute("download") ||
      !["http:", "https:", "blob:", "data:"].includes(
        new URL(this.href).protocol,
      )
    )
      return original.call(this);
    const parent = this.parentNode;
    const next = this.nextSibling;
    const holder = document.createElement("div");
    holder.hidden = true;
    holder.appendChild(this);
    document.documentElement.appendChild(holder);
    try {
      return original.call(this);
    } finally {
      if (parent)
        parent.insertBefore(this, next?.parentNode === parent ? next : null);
      else this.remove();
      holder.remove();
    }
  };
  Object.defineProperty(prototype, "click", {
    configurable: true,
    writable: true,
    value: wrapper,
  });
  target[`${name}_detached`] = { prototype, descriptor, wrapper, lifecycle };
}
