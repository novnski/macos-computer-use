import { updateCursor } from "./activity";
import type { rustDocumentRuntime } from "./rust-browser-dom";
import { guardRustPoint } from "./rust-browser-point";
import { Refusal } from "./rust-browser-policy";
import type { Reply, Send } from "./rust-browser-types";

type Point = { x: number; y: number };
const aliases: Record<string, string> = {
  CMD: "Meta",
  COMMAND: "Meta",
  SUPER: "Meta",
  CTRL: "Control",
  OPTION: "Alt",
  RETURN: "Enter",
  ESC: "Escape",
  UP: "ArrowUp",
  DOWN: "ArrowDown",
  LEFT: "ArrowLeft",
  RIGHT: "ArrowRight",
  SPACE: " ",
};
function keyPacket(input: string) {
  const parts = input
      .split("+")
      .map((part) => aliases[part.toUpperCase()] ?? part),
    key = parts.pop() ?? "";
  let modifiers = 0;
  for (const modifier of parts) {
    const bit = (
      { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as Record<string, number>
    )[modifier];
    if (!bit) throw new Refusal("unsupported_key");
    modifiers |= bit;
  }
  const codes: Record<string, number> = {
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    Shift: 16,
    Control: 17,
    Alt: 18,
    Escape: 27,
    " ": 32,
    PageUp: 33,
    PageDown: 34,
    End: 35,
    Home: 36,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Delete: 46,
    Meta: 91,
    Insert: 45,
  };
  const code =
    codes[key] ??
    (key.length === 1
      ? key.toUpperCase().charCodeAt(0)
      : /^F(?:[1-9]|1\d|2[0-4])$/.test(key)
        ? 111 + Number(key.slice(1))
        : undefined);
  if (code === undefined) throw new Refusal("unsupported_key");
  return { key, windowsVirtualKeyCode: code, modifiers };
}
export async function rustBrowserInput(
  params: Record<string, unknown>,
  tabId: number,
  runtime: Awaited<ReturnType<typeof rustDocumentRuntime>>,
  send: Send,
  dispatched: () => void,
  release: Send = send,
): Promise<Reply> {
  const kind = params.kind;
  if (
    ![
      "click",
      "move",
      "drag",
      "wheel",
      "keypress",
      "insertText",
      "down",
      "up",
      "mouseDown",
      "mouseUp",
    ].includes(String(kind))
  )
    throw new Refusal("invalid_input");
  let points: Point[] = [];
  if (kind === "drag" || (kind === "move" && Array.isArray(params.path))) {
    if (
      !Array.isArray(params.path) ||
      params.path.length < (kind === "drag" ? 2 : 1) ||
      params.path.length > 1000
    )
      throw new Refusal("invalid_drag_path");
    points = params.path as Point[];
  } else if (
    ["click", "move", "wheel", "mouseDown", "mouseUp"].includes(String(kind))
  )
    points = [{ x: Number(params.x), y: Number(params.y) }];
  for (const point of points)
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y))
      throw new Refusal("invalid_coordinates");
  const origin =
    runtime.frame.id !== runtime.tree.frame.id
      ? await runtime.offset()
      : { x: 0, y: 0 };
  const root =
    runtime.frame.id !== runtime.tree.frame.id ? await runtime.main() : runtime;
  const targets: { point?: Point; frameId: string }[] = [];
  for (const point of points) {
    const guard = await guardRustPoint(root, {
      x: point.x + origin.x,
      y: point.y + origin.y,
    });
    if (!guard.ok) return guard;
    targets.push(guard.data as { point?: Point; frameId: string });
    if (!((guard.data?.frames ?? []) as string[]).includes(runtime.frame.id))
      throw new Refusal("element_occluded");
  }
  if (!points.length) {
    const guard = await guardRustPoint(runtime);
    if (!guard.ok) return guard;
    targets.push(guard.data as { point?: Point; frameId: string });
  }
  if (params.ref !== undefined) {
    if (typeof params.ref !== "string") throw new Refusal("invalid_input");
    for (const point of points) {
      const hit = await runtime.run("probe", { ref: params.ref, point });
      if (!hit.ok) return hit;
    }
  }
  const modifiers = Array.isArray(params.keys) ? params.keys : [];
  if (
    modifiers.length > 4 ||
    modifiers.some(
      (key) =>
        typeof key !== "string" ||
        !["Alt", "Control", "Meta", "Shift"].includes(
          aliases[key.toUpperCase()] ?? key,
        ),
    )
  )
    throw new Refusal("unsupported_key");
  let mask = 0;
  for (const key of modifiers)
    mask |= (
      { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as Record<string, number>
    )[aliases[String(key).toUpperCase()] ?? String(key)];
  const button = (
    {
      1: "left",
      2: "middle",
      3: "right",
      4: "back",
      5: "forward",
      left: "left",
      middle: "middle",
      right: "right",
      back: "back",
      forward: "forward",
    } as Record<string, string>
  )[String(params.button ?? 1)];
  if (!button) throw new Refusal("invalid_button");
  const clicks = Number(params.clickCount ?? 1),
    delay = Number(params.delay ?? 0);
  if (
    !Number.isInteger(clicks) ||
    clicks < 1 ||
    clicks > 3 ||
    !Number.isFinite(delay) ||
    delay < 0 ||
    delay > 1000
  )
    throw new Refusal("invalid_input");
  if (
    kind === "insertText" &&
    (typeof params.text !== "string" || params.text.length > 32768)
  )
    throw new Refusal("invalid_input");
  if (
    kind === "wheel" &&
    (!Number.isFinite(params.deltaX) || !Number.isFinite(params.deltaY))
  )
    throw new Refusal("invalid_input");
  const packet = ["keypress", "down", "up"].includes(String(kind))
    ? keyPacket(String(params.key ?? ""))
    : undefined;
  if (packet) packet.modifiers |= mask;
  const expect = async (data: Record<string, unknown>, point?: Point) => {
    const at = point
        ? Math.max(
            0,
            points.findIndex(
              (value) => value.x === point.x && value.y === point.y,
            ),
          )
        : 0,
      target = targets[at] ?? targets[0];
    const owner =
      target.frameId === runtime.frame.id
        ? runtime
        : await runtime.child(target.frameId);
    const expected = {
      ...data,
      ...(data.kind === "pointerdown" && target.point ? target.point : {}),
    };
    const result = await owner.run("expect_input", { args: [expected] });
    if (!result.ok)
      throw new Refusal(result.error?.code ?? "user_interaction_active");
  };
  const mouse = async (
    type: string,
    point: Point,
    extra: Record<string, unknown> = {},
  ) => {
    if (type === "mousePressed")
      await expect({ kind: "pointerdown", ...point }, point);
    if (type === "mouseWheel")
      await expect(
        { kind: "wheel", deltaX: params.deltaX, deltaY: params.deltaY },
        point,
      );
    return (type === "mouseReleased" ? release : send)(
      "Input.dispatchMouseEvent",
      {
        type,
        x: point.x + origin.x,
        y: point.y + origin.y,
        modifiers: mask,
        ...extra,
      },
    );
  };
  dispatched();
  if (kind === "insertText") {
    await expect({ kind: "beforeinput", text: params.text });
    await send("Input.insertText", { text: params.text });
  } else if (packet) {
    if (kind === "up")
      await release("Input.dispatchKeyEvent", { ...packet, type: "keyUp" });
    else
      try {
        await expect({ kind: "keydown", key: packet.key });
        if (packet.key.length === 1 && !(packet.modifiers & 6))
          await expect({ kind: "beforeinput", text: packet.key });
        await send("Input.dispatchKeyEvent", {
          ...packet,
          type: "keyDown",
          ...(packet.key.length === 1 && !(packet.modifiers & 6)
            ? { text: packet.key }
            : packet.key === "Enter"
              ? { text: "\r" }
              : {}),
          // macOS Chrome runs ⌘A through its menu, which a synthetic key never reaches, so the
          // editing command travels with the key. Clipboard shortcuts are deliberately not mapped:
          // ⌘V would paste the user's clipboard without the clipboard API's authorization.
          ...(packet.modifiers === 4 && packet.key.toLowerCase() === "a"
            ? { commands: ["selectAll"] }
            : {}),
        });
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      } finally {
        if (kind !== "down")
          await release("Input.dispatchKeyEvent", { ...packet, type: "keyUp" });
      }
  } else if (kind === "move")
    for (const point of points) await mouse("mouseMoved", point);
  else if (kind === "wheel")
    await mouse("mouseWheel", points[0], {
      deltaX: params.deltaX,
      deltaY: params.deltaY,
    });
  else if (kind === "mouseDown" || kind === "mouseUp")
    await mouse(
      kind === "mouseDown" ? "mousePressed" : "mouseReleased",
      points[0],
      { button, buttons: kind === "mouseDown" ? 1 : 0, clickCount: clicks },
    );
  else if (kind === "click") {
    await mouse("mouseMoved", points[0]);
    for (let count = 1; count <= clicks; count++)
      try {
        await mouse("mousePressed", points[0], {
          button,
          buttons: (
            { left: 1, right: 2, middle: 4, back: 8, forward: 16 } as Record<
              string,
              number
            >
          )[button],
          clickCount: count,
        });
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      } finally {
        await mouse("mouseReleased", points[0], {
          button,
          buttons: 0,
          clickCount: count,
        });
      }
  } else {
    await mouse("mouseMoved", points[0]);
    try {
      await mouse("mousePressed", points[0], {
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      for (const point of points.slice(1))
        await mouse("mouseMoved", point, { button: "left", buttons: 1 });
    } finally {
      await mouse("mouseReleased", points.at(-1) as Point, {
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    }
  }
  const point = points.at(-1);
  if (point)
    await updateCursor(
      tabId,
      point.x + origin.x,
      point.y + origin.y,
      kind === "click",
    ).catch(() => {});
  return {
    ok: true,
    data: {
      delivery: "delivered_unverified",
      requiresObservation: true,
      ...(point
        ? { targetPoint: { x: point.x + origin.x, y: point.y + origin.y } }
        : {}),
    },
  };
}
