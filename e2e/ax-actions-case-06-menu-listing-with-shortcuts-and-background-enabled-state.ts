import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
export async function scenario6(suiteContext: {
  listing: Record<string, unknown>;
  ok: typeof import("./ax-actions.js").ok;
  app: typeof import("./ax-actions.js").app;
  dir: typeof import("./ax-actions.js").dir;
}) {
  const { ok, app, dir } = suiteContext;

  suiteContext.listing = await ok("macos_menu", {
    action: "list",
    app: app(),
  });
  await writeFile(
    resolve(dir, "menu-list.json"),
    JSON.stringify(suiteContext.listing, null, 2),
  );
  const items = suiteContext.listing.items as {
    path: string[];
    enabled?: boolean;
    shortcut?: string;
    hasSubmenu: boolean;
  }[];
  const get = (...path: string[]) => {
    const found = items.find(
      (item) => item.path.join(" > ") === path.join(" > "),
    );
    assert.ok(found, `missing ${path.join(" > ")}`);
    return found;
  };
  assert.equal(suiteContext.listing.background, true);
  assert.ok(
    !items.some((item) => item.path[0] === "Apple"),
    "Apple menu omitted",
  );
  assert.equal(get("Actions", "Delegate Command").shortcut, "cmd+j");
  assert.equal(get("Actions", "Delegate Command").enabled, true);
  assert.equal(
    get("Actions", "Window Command").enabled,
    false,
    "window command disabled in background",
  );
  assert.equal(get("Actions", "Disabled Command").enabled, false);
  assert.equal(get("Actions", "Disabled Command").shortcut, "alt+cmd+d");
  assert.equal(get("Actions", "Context Command").shortcut, "shift+cmd+y");
  assert.equal(get("Actions", "Arrow Command").shortcut, "ctrl+cmd+right");
  assert.equal(get("Actions", "More", "Nested Command").shortcut, "alt+cmd+n");
  assert.equal(get("Actions", "More").hasSubmenu, true);
  return {
    count: items.length,
    upperKey: get("Actions", "Upper Key Command").shortcut,
    truncated: suiteContext.listing.truncated,
  };
}
