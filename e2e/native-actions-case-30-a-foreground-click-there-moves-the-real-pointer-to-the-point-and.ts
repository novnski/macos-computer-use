import assert from "node:assert/strict";
import { lstat, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { productRuntime } from "../scripts/product-entrypoints.js";
import { frontmostApp } from "./focus-guard.js";
import type { FixtureEvent, FixtureState } from "./native-actions.js";
export async function scenario30(suiteContext: {
  ok: typeof import("./native-actions.js").ok;
  observe: typeof import("./native-actions.js").observe;
  vcl: { id: string; read: () => Promise<FixtureState> };
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  until: typeof import("./native-actions.js").until;
}) {
  const { ok, observe, vcl, center, find, until } = suiteContext;

  let policyReadback: unknown;
  if (
    productRuntime() === "rust" &&
    process.env.MACOS_COMPUTER_USE_E2E_VM === "1"
  ) {
    const policyPath = process.env.MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE;
    assert.ok(
      policyPath,
      "VM foreground suite requires an isolated Rust policy",
    );
    const [directory, file] = await Promise.all([
      lstat(dirname(policyPath)),
      lstat(policyPath),
    ]);
    assert.equal(directory.isDirectory(), true);
    assert.equal(file.isFile(), true);
    assert.equal(directory.uid, process.getuid?.());
    assert.equal(file.uid, process.getuid?.());
    assert.equal(directory.mode & 0o777, 0o700);
    assert.equal(file.mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(policyPath, "utf8")), {
      mode: "always",
      idleSeconds: 30,
    });
    const feedback = await ok("macos_feedback");
    const policy = feedback.foregroundPolicy as
      | {
          mode?: string;
          allowedNow?: boolean;
          persistent?: boolean;
        }
      | undefined;
    assert.equal(policy?.mode, "always", JSON.stringify(feedback));
    assert.equal(policy?.allowedNow, true, JSON.stringify(feedback));
    assert.equal(policy?.persistent, true, JSON.stringify(feedback));
    policyReadback = policy;
  }

  const beforeFront = frontmostApp();
  assert.notEqual(
    beforeFront.pid,
    Number(vcl.id),
    "target begins in the background",
  );
  const priorPresses = (await vcl.read()).events.filter(
    (event) => event.kind === "probe_down",
  ).length;
  const before = (await ok("macos_permissions")).hardwarePointer as {
    x: number;
    y: number;
  };
  const o = await observe(vcl.id);
  const point = center(find(o, "Pointer probe"));
  const data = await ok("macos_click", {
    observationId: o.observationId,
    ...point,
    delivery: "foreground",
  });
  const pressed = await until(
    vcl.read,
    (value) =>
      value.events.filter((event) => event.kind === "probe_down").length >
      priorPresses,
    "probe pressed",
  );
  const press = pressed.events.filter((event) => event.kind === "probe_down")[
    priorPresses
  ] as FixtureEvent & {
    pointer: { x: number; y: number };
  };
  // The stand-in reads the real pointer at the press, as LibreOffice does.
  assert.ok(
    Math.abs(press.pointer.x - point.x) <= 2 &&
      Math.abs(press.pointer.y - point.y) <= 2,
    JSON.stringify({ press, point }),
  );
  if (productRuntime() === "rust") {
    const route = data.pointerRoute as {
      hardwarePointerMoved?: boolean;
      pointerRestored?: boolean;
    };
    const lease = data.foregroundLease as {
      targetPid?: number;
      previousPid?: number;
      restored?: boolean;
    };
    assert.equal(route?.hardwarePointerMoved, true);
    assert.equal(route?.pointerRestored, true);
    assert.equal(lease?.targetPid, Number(vcl.id));
    assert.equal(lease?.previousPid, beforeFront.pid);
    assert.equal(lease?.restored, true);
  } else {
    assert.equal(
      (data.pointer as { movedPointer?: boolean }).movedPointer,
      true,
    );
  }
  const after = await until(
    async () =>
      (await ok("macos_permissions")).hardwarePointer as {
        x: number;
        y: number;
      },
    (value) => Math.hypot(value.x - before.x, value.y - before.y) <= 1.5,
    "pointer back",
  );
  const afterFront = await until(
    async () => frontmostApp(),
    (value) => value.pid === beforeFront.pid,
    "previous foreground app restored",
  );
  assert.equal(
    (await vcl.read()).events.filter((event) => event.kind === "probe_down")
      .length,
    priorPresses + 1,
    "exactly one probe press was delivered",
  );
  return {
    press: press.pointer,
    point,
    before,
    after,
    beforeFront,
    afterFront,
    policyReadback,
  };
}
