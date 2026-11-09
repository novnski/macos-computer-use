import type { Case, FixtureState } from "./chromium-input.js";
import type { Effect } from "./chromium-input-phase-02.js";
export async function phase3(suiteContext: {
  evaluate: <T>(expression: string) => Promise<T>;
  pageTabs: () => Promise<{ targetId: string; type: string; url: string }[]>;
  scrollStart: { x: number; y: number };
  eventually: typeof import("./chromium-input.js").eventually;
  target: typeof import("./chromium-input.js").target;
}) {
  const { evaluate, pageTabs, scrollStart, eventually, target } = suiteContext;

  async function effect(c: Case): Promise<Effect> {
    if (c.app === "chromium") {
      type Log = {
        type: string;
        id: string;
        button: number;
        deltaX?: number;
        deltaY?: number;
        meta: boolean;
        trusted: boolean;
        active: boolean;
        detail: number;
        focus: boolean;
        vis: string;
      };
      type PageState = {
        log: Log[];
        selection: string[];
        hash: string;
        href: string;
        active: string;
        scrollTop: number;
        vis: string;
        focus: boolean;
      };
      const read = async () => {
        const state = await evaluate<PageState>("window.__state()");
        const tabs = await pageTabs();
        return {
          state,
          tabs: tabs.length,
          tabUrls: tabs.map((tab) => tab.url),
        };
      };
      const judge = ({
        state,
        tabs,
        tabUrls,
      }: {
        state: PageState;
        tabs: number;
        tabUrls: string[];
      }): Effect => {
        const on = (type: string, id: string) =>
          state.log.filter((item) => item.type === type && item.id === id);
        const id = {
          button_click: "btn",
          ax_press: "btn",
          link_click: "link",
          list_select: "o3",
          input_focus: "text",
          right_click: "ctx",
          ax_show_menu: "ctx",
          double_click: "dbl",
          scroll: "scroller",
        }[c.action];
        const clicks = on("click", id);
        const downs = on("mousedown", id);
        const commandSeen = state.log.some(
          (item) => item.id === id && item.meta,
        );
        const activation = clicks.concat(downs).some((item) => item.active);
        const detail = {
          ...state,
          tabs,
          tabUrls,
          wheel: state.log
            .filter((item) => item.type === "wheel")
            .map(({ deltaX, deltaY }) => ({ deltaX, deltaY })),
          log: state.log.map(
            (item) =>
              `${item.type}#${item.id}:b${item.button}${item.meta ? "+meta" : ""}:d${item.detail}${item.active ? ":ua" : ""}${item.focus ? ":focus" : ""}:${item.vis}`,
          ),
        };
        const base = { commandSeen, userActivation: activation, detail };
        switch (c.action) {
          case "button_click":
          case "ax_press":
            return {
              ...base,
              received: clicks.length > 0,
              meaningOk: clicks.length === 1 && !commandSeen,
            };
          case "link_click":
            return {
              ...base,
              received: clicks.length > 0,
              meaningOk:
                clicks.length === 1 &&
                (c.modifier === "command"
                  ? clicks[0]?.meta === true &&
                    clicks[0]?.trusted === true &&
                    state.hash === "" &&
                    tabs === 2 &&
                    tabUrls.includes(new URL("#linked", state.href).href)
                  : clicks[0]?.meta === false &&
                    state.hash === "#linked" &&
                    tabs === 1),
            };
          case "list_select":
            return {
              ...base,
              received: clicks.length > 0,
              meaningOk: JSON.stringify(state.selection) === '["o3"]',
            };
          case "input_focus":
            return {
              ...base,
              received: downs.length > 0,
              meaningOk: downs.length > 0 && state.active === "text",
            };
          case "right_click":
          case "ax_show_menu": {
            const menus = on("contextmenu", id);
            const coerced =
              clicks.length > 0 || downs.some((item) => item.button === 0);
            return {
              ...base,
              received:
                menus.length > 0 || downs.length > 0 || clicks.length > 0,
              meaningOk: menus.length === 1 && !coerced && !commandSeen,
              coercedToLeft: coerced,
            };
          }
          case "double_click":
            return {
              ...base,
              received: downs.length > 0,
              meaningOk: on("dblclick", id).length === 1 && !commandSeen,
            };
          // "down" from mid-document: the position and every DOM wheel delta point down.
          case "scroll":
            return {
              detail,
              received:
                detail.wheel.length > 0 || state.scrollTop !== scrollStart.y,
              meaningOk:
                state.scrollTop > scrollStart.y &&
                detail.wheel.every((item) => (item.deltaY ?? 0) >= 0),
            };
        }
      };
      const settled = await eventually(
        read,
        (value) => judge(value).meaningOk,
        1500,
      );
      await Bun.sleep(150);
      return judge(settled ?? (await read()));
    }
    const judge = (state: FixtureState): Effect => {
      const detail = {
        selection: state.selection,
        presses: state.presses,
        links: state.links,
        mouse: state.mouse,
        frontmost: state.frontmost,
        keyWindow: state.keyWindow,
      };
      const commandSeen = state.mouse.some((item) => item.command);
      switch (c.action) {
        case "button_click":
        case "ax_press":
          return {
            received: state.presses.length > 0,
            meaningOk: state.presses.length === 1 && !state.presses[0].command,
            commandSeen:
              commandSeen || state.presses.some((item) => item.command),
            detail,
          };
        case "link_click":
          return {
            received: state.links.length > 0,
            meaningOk:
              state.links.length === 1 && state.links[0].meaning === "open",
            commandSeen:
              commandSeen || state.links.some((item) => item.command),
            detail,
          };
        case "list_select":
          return {
            received: JSON.stringify(state.selection) !== "[0]",
            meaningOk: JSON.stringify(state.selection) === "[2]",
            commandSeen,
            detail,
          };
        case "right_click": {
          const rights = state.mouse.filter((item) => item.type === 3);
          return {
            received: rights.length > 0,
            meaningOk: rights.length === 1 && !rights[0].command,
            commandSeen,
            coercedToLeft: state.mouse.some((item) => item.type === 1),
            detail,
          };
        }
        case "double_click": {
          const doubles = state.mouse.filter(
            (item) => item.type === 1 && item.clickCount === 2,
          );
          return {
            received: state.mouse.some((item) => item.type === 1),
            meaningOk: doubles.length === 1 && !commandSeen,
            commandSeen,
            detail,
          };
        }
        // "down" from mid-document: the position moves down and AppKit received no wheel
        // pointing up (negative scrollingDeltaY scrolls toward the end).
        case "scroll":
          return {
            received:
              state.wheel.length > 0 || state.scroll.y !== scrollStart.y,
            meaningOk:
              state.scroll.y > scrollStart.y &&
              state.wheel.every((item) => item.deltaY <= 0),
            commandSeen,
            detail: { ...detail, scroll: state.scroll, wheel: state.wheel },
          };
        default:
          return { received: false, meaningOk: false, detail };
      }
    };
    const settled = await eventually(
      () => target.state(),
      (state) => judge(state).meaningOk,
      1500,
    );
    await Bun.sleep(150);
    return judge(settled ?? (await target.state()));
  }
  return { effect };
}
