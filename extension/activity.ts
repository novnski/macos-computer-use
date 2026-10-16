type OwnedTab = {
  originalGroup: number;
  originalIndex: number;
  originalWindow: number;
  groupInfo?: chrome.tabGroups.TabGroup;
  owners: Set<string>;
  created: boolean;
  keep: boolean;
  badge: "active" | "deliverable" | "handoff";
  groupId: number;
};
const tabs = new Map<number, OwnedTab>();
const groups = new Map<string, number>();
const iconCache = new Map<number, string>();
const names = new Map<string, string>();

export function ownedTabs(taskId: string) {
  return [...tabs]
    .filter(([, tab]) => tab.owners.has(taskId))
    .map(([id]) => id);
}
export async function nameTask(taskId: string, name: string) {
  names.set(taskId, name);
  await Promise.all(
    [...groups]
      .filter(([key]) => key.startsWith(`${taskId}:`))
      .map(([, id]) => chrome.tabGroups.update(id, { title: `↖ ${name}` })),
  );
}

function renderFeedback(
  mode: "active" | "deliverable" | "handoff" | "clear",
  favicon: string,
  x?: number,
  y?: number,
  pressed = false,
) {
  type State = {
    originals: Map<HTMLLinkElement, string | null>;
    created: HTMLLinkElement[];
    badge: string;
    observer?: MutationObserver;
    cursor: HTMLDivElement;
    mode: string;
  };
  const root = window as unknown as { __macosComputerUseFeedback?: State };
  const existing = root.__macosComputerUseFeedback;
  if (mode === "clear") {
    if (!existing) return;
    existing.observer?.disconnect();
    existing.cursor.remove();
    for (const [link, href] of existing.originals) {
      if (link.href !== existing.badge) continue;
      if (href === null) link.removeAttribute("href");
      else link.setAttribute("href", href);
    }
    for (const link of existing.created)
      if (link.href === existing.badge) link.remove();
    delete root.__macosComputerUseFeedback;
    return;
  }
  const path =
    "M3.04536 4.45259C2.7582 3.60299 3.60299 2.7582 4.45259 3.04536L14.1828 6.33403C15.1637 6.66558 15.0872 8.08006 14.0715 8.39045L10.2994 9.54319C9.93919 9.65327 9.65327 9.93919 9.54319 10.2994L8.39046 14.0715C8.08007 15.0872 6.66558 15.1637 6.33404 14.1828L3.04536 4.45259Z";
  let state = existing;
  if (!state) {
    const cursor = document.createElement("div");
    cursor.dataset.macosComputerUseCursor = "true";
    cursor.setAttribute("aria-hidden", "true");
    Object.assign(cursor.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: "24px",
      height: "24px",
      zIndex: "2147483647",
      pointerEvents: "none",
      opacity: "0",
      transition: "transform 160ms cubic-bezier(.2,.8,.2,1),opacity 120ms",
      filter: "drop-shadow(0 1px 2px #0006)",
      transformOrigin: "4px 4px",
    });
    cursor.innerHTML = `<svg viewBox="0 0 18 18" width="24" height="24"><path d="${path}" fill="black" stroke="white" stroke-width="1.25" stroke-linejoin="round"/></svg>`;
    document.documentElement.appendChild(cursor);
    state = { originals: new Map(), created: [], badge: "", cursor, mode };
    root.__macosComputerUseFeedback = state;
  }
  state.mode = mode;
  const escapeXML = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;");
  const symbol =
    mode === "active"
      ? `<path d="${path}" fill="black" stroke="white" stroke-width="1.5" stroke-linejoin="round" paint-order="stroke fill" transform="translate(-2 -2) scale(2.1)"/>`
      : `<circle cx="24" cy="24" r="7" fill="${mode === "deliverable" ? "#22c55e" : "#facc15"}"/>`;
  const badge = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" data-macos-computer-use-badge="true" width="32" height="32" viewBox="0 0 32 32">${favicon ? `<image href="${escapeXML(favicon)}" width="32" height="32" opacity="${mode === "active" ? 0.3 : 1}"/>` : ""}${symbol}</svg>`)}`;
  const oldBadge = state.badge;
  state.badge = badge;
  const apply = () => {
    const links = [
      ...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'),
    ];
    if (!links.length) {
      const link = document.createElement("link");
      link.rel = "icon";
      (document.head ?? document.documentElement).appendChild(link);
      state.created.push(link);
      links.push(link);
    }
    for (const link of links) {
      if (link.href === state.badge) continue;
      if (link.href !== oldBadge && !state.created.includes(link))
        state.originals.set(link, link.getAttribute("href"));
      link.href = state.badge;
    }
  };
  state.observer?.disconnect();
  apply();
  state.observer = new MutationObserver(apply);
  if (document.head)
    state.observer.observe(document.head, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["href", "rel"],
    });
  if (x !== undefined && y !== undefined) {
    state.cursor.style.opacity = "1";
    state.cursor.style.transform = `translate(${x - 4}px,${y - 4}px) scale(${pressed ? 0.86 : 1})`;
  }
  if (mode !== "active") state.cursor.style.opacity = "0";
}
async function favicon(tabId: number) {
  if (iconCache.has(tabId)) return iconCache.get(tabId) as string;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = new URL(chrome.runtime.getURL("/_favicon/"));
    url.searchParams.set("pageUrl", tab.url ?? "");
    url.searchParams.set("size", "32");
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const value = `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
    iconCache.set(tabId, value);
    return value;
  } catch {
    return "";
  }
}
async function publish(
  tabId: number,
  mode: "active" | "deliverable" | "handoff" | "clear",
  x?: number,
  y?: number,
  pressed = false,
) {
  const icon = mode === "clear" ? "" : await favicon(tabId);
  const expression = `(${renderFeedback.toString()})(${JSON.stringify(mode)},${JSON.stringify(icon)},${x === undefined ? "undefined" : x},${y === undefined ? "undefined" : y},${pressed})`;
  await chrome.debugger
    .sendCommand({ tabId }, "Runtime.evaluate", {
      expression,
      returnByValue: true,
    })
    .catch(() => {});
}
export async function leaseTab(
  tabId: number,
  taskId: string,
  created = false,
  label = "macOS Computer Use",
) {
  let record = tabs.get(tabId);
  if (record) {
    record.owners.add(taskId);
    if (created) record.created = true;
    record.badge = "active";
    await publish(tabId, "active");
    return;
  }
  const tab = await chrome.tabs.get(tabId);
  const groupInfo =
    tab.groupId >= 0
      ? await chrome.tabGroups.get(tab.groupId).catch(() => undefined)
      : undefined;
  const key = `${taskId}:${tab.windowId}`;
  let group = groups.get(key);
  if (
    group !== undefined &&
    !(await chrome.tabGroups.get(group).catch(() => undefined))
  )
    group = undefined;
  group =
    group === undefined
      ? await chrome.tabs.group({ tabIds: tabId })
      : await chrome.tabs.group({ tabIds: tabId, groupId: group });
  groups.set(key, group);
  await chrome.tabGroups.update(group, {
    title: `↖ ${names.get(taskId) ?? label}`,
    color: "blue",
    collapsed: false,
  });
  record = {
    originalGroup: tab.groupId,
    originalIndex: tab.index,
    originalWindow: tab.windowId,
    groupInfo,
    owners: new Set([taskId]),
    created,
    keep: false,
    badge: "active",
    groupId: group,
  };
  tabs.set(tabId, record);
  await publish(tabId, "active");
}
export async function updateCursor(
  tabId: number,
  x: number,
  y: number,
  pressed: boolean,
) {
  if (tabs.has(tabId)) await publish(tabId, "active", x, y, pressed);
}
export async function refreshBadge(tabId: number) {
  const record = tabs.get(tabId);
  iconCache.delete(tabId);
  if (record) await publish(tabId, record.badge);
}
export async function markTab(tabId: number, mode: "deliverable" | "handoff") {
  const record = tabs.get(tabId);
  if (!record) throw new Error("Tab has no active lease");
  record.keep = true;
  record.badge = mode;
  await publish(tabId, mode);
}
export async function endTask(taskId: string) {
  const restored = new Map<number, number>();
  for (const [tabId, record] of [...tabs].sort(
    (a, b) => a[1].originalIndex - b[1].originalIndex,
  )) {
    record.owners.delete(taskId);
    if (record.owners.size) continue;
    if (record.created && !record.keep) {
      tabs.delete(tabId);
      await chrome.tabs.remove(tabId).catch(() => {});
      continue;
    }
    await publish(tabId, record.keep ? record.badge : "clear");
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab && tab.groupId === record.groupId && !record.created) {
      if (record.originalGroup >= 0) {
        let destination =
          restored.get(record.originalGroup) ?? record.originalGroup;
        if (!(await chrome.tabGroups.get(destination).catch(() => undefined))) {
          destination = await chrome.tabs.group({ tabIds: tabId });
          restored.set(record.originalGroup, destination);
          if (record.groupInfo)
            await chrome.tabGroups.update(destination, {
              title: record.groupInfo.title,
              color: record.groupInfo.color,
              collapsed: record.groupInfo.collapsed,
            });
        } else await chrome.tabs.group({ tabIds: tabId, groupId: destination });
      } else await chrome.tabs.ungroup(tabId);
      if (tab.windowId === record.originalWindow)
        await chrome.tabs
          .move(tabId, { index: record.originalIndex })
          .catch(() => {});
    }
    if (!record.keep) tabs.delete(tabId);
  }
  for (const key of groups.keys())
    if (key.startsWith(`${taskId}:`)) groups.delete(key);
}
/** Removes the cursor and badge (deliverables keep theirs) while the page is still reachable. */
export async function settleFeedback(tabId: number) {
  const record = tabs.get(tabId);
  if (record) await publish(tabId, record.keep ? record.badge : "clear");
}
export function forgetTab(tabId: number) {
  tabs.delete(tabId);
  iconCache.delete(tabId);
}
