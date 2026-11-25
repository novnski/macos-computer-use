// VM-only independent value-update case with explicit stable content accessibility.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { signForTests } from "./sign.js";

type Box = { x: number; y: number; width: number; height: number };
type State = {
  pid: number;
  windowId: number;
  projectedChildren: number;
  clicks: number;
  frameNumber: number;
  animating: boolean;
};
type Row = {
  elementId: string;
  parent?: string;
  role: string;
  title?: string;
  description?: string;
  actions: string[];
  identifier?: string;
  subrole?: string;
  value?: string;
  secure?: boolean;
  bounds?: Box;
};
type View = {
  app: { pid: number };
  elements: Row[];
  windows: {
    windowId: number;
    title: string;
    onScreen: boolean;
    match: string;
  }[];
  truncated: boolean;
  appUnresponsive?: unknown;
};

const windowTitle = "Coherence volatile status fixture";
const statusId = "volatile-status";
const buttonId = "volatile-increment";
const secureId = "volatile-secure";
const canary = "volatile-fixture-canary";
const canaryFragments = Array.from({ length: canary.length - 11 }, (_, index) =>
  canary.slice(index, index + 12),
);
const chrome = /AX(?:Close|Minimize|FullScreen|Zoom)Button/;

function isDescendant(row: Row, ancestor: Row, byId: Map<string, Row>) {
  const visited = new Set<string>();
  for (let parent = row.parent; parent; parent = byId.get(parent)?.parent) {
    if (parent === ancestor.elementId) return true;
    if (visited.has(parent)) return false;
    visited.add(parent);
  }
  return false;
}

function uniqueControl(rows: Row[], identifier: string, role: string) {
  const labeled = rows.filter((row) => row.identifier === identifier);
  const candidates = labeled.filter((row) => row.role === role);
  assert.ok(candidates.length <= 1, `duplicate ${identifier} ${role}`);
  const control = candidates[0];
  if (control && labeled.length > 1) {
    const wrapper = labeled.find((row) => row !== control);
    // AppKit projects a real control through one AXUnknown parent with the
    // same frame and identifier. Siblings and other duplicate rows are ambiguous.
    assert.ok(
      labeled.length === 2 &&
        wrapper?.role === "AXUnknown" &&
        !wrapper.subrole &&
        !wrapper.secure &&
        wrapper.actions.length === 0 &&
        wrapper.elementId === control.parent &&
        rows.filter((row) => row.parent === wrapper.elementId).length === 1 &&
        (identifier === secureId || !wrapper.value),
      `ambiguous ${identifier} projection`,
    );
    if (identifier === secureId) {
      assert.notEqual(
        valueForm(wrapper.value),
        "other",
        "secure wrapper value must be empty or masked",
      );
    }
    assert.ok(positiveBox(wrapper.bounds));
    assert.deepEqual(
      wrapper.bounds,
      control.bounds,
      `same ${identifier} frame`,
    );
  }
  return control;
}

function valueForm(value: string | undefined) {
  if (!value) return "empty";
  if (value === "[REDACTED]") return "redacted";
  if (/^[•●◦∙·*]+$/u.test(value)) return "mask_glyphs";
  return "other";
}

function containsCanary(row: Row) {
  return [row.value, row.title, row.description, row.identifier].some(
    (value) => {
      const lower = value?.toLowerCase();
      return lower && canaryFragments.some((part) => lower.includes(part));
    },
  );
}

function positiveBox(bounds: Box | undefined): bounds is Box {
  return (
    bounds !== undefined &&
    [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

async function readyContent(
  client: Client,
  initial: State,
  attempts: unknown[],
) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const remaining = deadline - Date.now();
    assert.ok(
      remaining > 0,
      `volatile fixture AX readiness timed out: ${JSON.stringify(attempts.at(-1))}`,
    );
    const reply = await client.callTool(
      {
        name: "macos_observe",
        arguments: {
          app: String(initial.pid),
          windowId: initial.windowId,
          format: "json",
        },
      },
      { timeout: remaining },
    );
    const body = reply.structuredContent as
      | { ok?: boolean; data?: View; error?: { code: string } }
      | undefined;
    if (reply.isError) {
      const code = body?.error?.code;
      attempts.push({ code });
      assert.ok(
        code === "app_not_running" || code === "window_not_found",
        `unexpected volatile fixture AX error: ${code}`,
      );
    } else {
      const view = body?.data;
      const hasProjection =
        view && Array.isArray(view.windows) && Array.isArray(view.elements);
      if (!hasProjection) attempts.push({ malformed: true, ok: body?.ok });
      assert.ok(body?.ok && hasProjection);
      const windows = view.windows.filter(
        (row) => row.windowId === initial.windowId,
      );
      const window = windows[0];
      const roots = view.elements.filter((row) => row.role === "AXWindow");
      const counts = {
        roots: roots.length,
        status: view.elements.filter((row) => row.identifier === statusId)
          .length,
        button: view.elements.filter((row) => row.identifier === buttonId)
          .length,
        secure: view.elements.filter((row) => row.identifier === secureId)
          .length,
      };
      attempts.push({
        pid: view.app?.pid,
        windowIds: view.windows.map((row) => row.windowId),
        onScreen: window?.onScreen,
        match: window?.match,
        truncated: view.truncated,
        unresponsive: Boolean(view.appUnresponsive),
        counts,
        rowCount: view.elements.length,
        rows: view.elements.slice(0, 64).map((row) => ({
          id: row.elementId,
          parent: row.parent,
          role: row.role,
          subrole: row.subrole,
          identifier: [statusId, buttonId, secureId].includes(
            row.identifier ?? "",
          )
            ? row.identifier
            : undefined,
          fixtureTitle: row.title === windowTitle,
          bounds: row.bounds,
          press: row.actions?.includes("AXPress"),
          secure: row.secure,
          redacted: row.value === "[REDACTED]",
          valueForm: valueForm(row.value),
          containsCanary: Boolean(containsCanary(row)),
          initialStatus: row.value === "Frame: 0",
        })),
      });
      assert.equal(view.app?.pid, initial.pid);
      assert.ok(windows.length <= 1, "duplicate exact native window");
      assert.equal(
        view.elements.some(containsCanary),
        false,
        "volatile secure value was exposed",
      );
      const selectedRoots = roots.filter(
        (row) => !row.parent && row.title === windowTitle,
      );
      assert.ok(selectedRoots.length <= 1, "duplicate fixture window root");
      const root = selectedRoots[0];
      if (window && root) {
        assert.equal(window.title, windowTitle);
        assert.equal(window.match, "window_id");
        assert.equal(
          view.elements[0],
          root,
          "exact native window root comes first",
        );
        const byId = new Map(view.elements.map((row) => [row.elementId, row]));
        assert.equal(byId.size, view.elements.length, "unique AX row IDs");
        const content = view.elements.filter((row) =>
          isDescendant(row, root, byId),
        );
        assert.equal(
          content.some((row) => chrome.test(row.subrole ?? "")),
          false,
          "fixture AX projection excludes native window chrome",
        );
        const status = uniqueControl(content, statusId, "AXStaticText");
        const button = uniqueControl(content, buttonId, "AXButton");
        const secure = uniqueControl(content, secureId, "AXTextField");
        if (status) assert.equal(status.value === "Frame: 0", true);
        if (button) assert.ok(button.actions.includes("AXPress"));
        if (secure) {
          assert.equal(secure.subrole, "AXSecureTextField");
          assert.equal(secure.secure, true);
          assert.equal(secure.value === "[REDACTED]", true);
        }
        if (
          window.onScreen &&
          !view.truncated &&
          !view.appUnresponsive &&
          status &&
          positiveBox(root.bounds) &&
          positiveBox(button?.bounds) &&
          positiveBox(secure?.bounds)
        ) {
          return {
            bounds: root.bounds,
            button: button.bounds,
            secure: secure.bounds,
          };
        }
      }
    }
    await Bun.sleep(40);
  }
}

async function stopFixture(fixture: BackgroundApp) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    fixture.kill();
    const exited = await Promise.race([
      fixture.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), 5_000);
      }),
    ]);
    assert.ok(
      exited,
      `volatile fixture ${fixture.pid} did not exit within 5 seconds`,
    );
  } finally {
    clearTimeout(timeout);
    fixture.stopWatching?.();
  }
}

export async function verifyVolatileStatus(
  call: typeof import("./coherence.js").call,
  client: Client,
) {
  assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only fixture");
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
      encoding: "utf8",
    }).trim(),
    "1",
  );
  const root = resolve(import.meta.dir, "..");
  const artifact = resolve(root, `artifacts/coherence-volatile-${Date.now()}`);
  const bundle = "dev.novnski.macos-computer-use.fixture.coherence-volatile";
  const fixtureApp = resolve(artifact, "Volatile Status Fixture.app");
  const statePath = resolve(artifact, "state.json");
  const pixelProbe = resolve(artifact, "PixelProbe");
  await mkdir(resolve(fixtureApp, "Contents/MacOS"), { recursive: true });
  const read = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as State;
  const until = async (predicate: (state: State) => boolean, label: string) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const state = await read();
      if (predicate(state)) return state;
      assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(state)}`);
      await Bun.sleep(30);
    }
  };
  const readiness: unknown[] = [];
  const evidence: Record<string, unknown> = { artifact, readiness };
  let fixture: BackgroundApp | undefined;
  let failure: { error: unknown } | undefined;
  try {
    for (const [source, destination, frameworks] of [
      [
        "e2e/CoherenceVolatileFixture.swift",
        resolve(fixtureApp, "Contents/MacOS/volatile-fixture"),
        ["-framework", "AppKit"],
      ],
      [
        "e2e/PixelProbe.swift",
        pixelProbe,
        ["-framework", "AppKit", "-framework", "AVFoundation"],
      ],
    ] as const) {
      try {
        execFileSync(
          "xcrun",
          [
            "swiftc",
            "-swift-version",
            "5",
            ...frameworks,
            source,
            "-o",
            destination,
          ],
          { cwd: root, stdio: "pipe", timeout: 30_000 },
        );
      } catch (error) {
        await writeFile(resolve(artifact, "compile.log"), String(error)).catch(
          () => {},
        );
        throw error;
      }
    }
    await writeFile(
      resolve(fixtureApp, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>Volatile Status Fixture</string><key>CFBundleExecutable</key><string>volatile-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    signForTests(fixtureApp);
    const focus = frontmostApp();
    fixture = await launchInBackground(fixtureApp, [statePath], async () =>
      existsSync(statePath) ? (await read()).pid : undefined,
    );
    const initial = await read();
    assert.ok(Number.isSafeInteger(initial.windowId) && initial.windowId > 0);
    assert.equal(initial.projectedChildren, 3);
    assert.equal(initial.animating, false);
    const { bounds, button, secure } = await readyContent(
      client,
      initial,
      readiness,
    );
    evidence.geometry = { bounds, button, secure };
    const pair = await call("macos_observe", {
      app: bundle,
      windowId: initial.windowId,
      includeScreenshot: true,
      format: "json",
    });
    const screenshot = pair.data.screenshot as {
      captureId: string;
      windowId: number;
    };
    assert.equal(screenshot.windowId, initial.windowId);
    assert.equal(typeof screenshot.captureId, "string");
    const images = pair.result.content.filter((item) => item.type === "image");
    assert.equal(images.length, 1);
    const image = images[0];
    assert.equal(image.mimeType, "image/png");
    const png = Buffer.from(image.data, "base64");
    assert.ok(png.length >= 24);
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const width = png.readUInt32BE(16),
      height = png.readUInt32BE(20);
    assert.ok(width > 0 && height > 0);
    const imagePath = resolve(artifact, "stable-window.png");
    await writeFile(imagePath, png);
    const sx = width / bounds.width,
      sy = height / bounds.height;
    const left = Math.floor((secure.x - bounds.x) * sx),
      top = Math.floor((secure.y - bounds.y) * sy);
    const right = Math.ceil((secure.x + secure.width - bounds.x) * sx),
      bottom = Math.ceil((secure.y + secure.height - bounds.y) * sy);
    assert.ok(
      left >= 0 &&
        top >= 0 &&
        right <= width &&
        bottom <= height &&
        right > left &&
        bottom > top,
    );
    const queries = resolve(artifact, "redaction-query.json");
    await writeFile(
      queries,
      JSON.stringify({
        regions: [
          {
            name: "secure",
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
          },
        ],
      }),
    );
    const pixels = JSON.parse(
      execFileSync(pixelProbe, [imagePath, queries], {
        encoding: "utf8",
        timeout: 5_000,
      }),
    ) as {
      width: number;
      height: number;
      regions: { pixels: number; min: number[]; max: number[] }[];
    };
    assert.equal(pixels.width, width);
    assert.equal(pixels.height, height);
    assert.equal(pixels.regions.length, 1);
    assert.equal(pixels.regions[0].pixels, (right - left) * (bottom - top));
    assert.deepEqual(pixels.regions[0].min, [120, 120, 120]);
    assert.deepEqual(pixels.regions[0].max, [120, 120, 120]);
    evidence.redaction = pixels.regions[0];
    const before = await read();
    assert.equal(before.clicks, 0);
    assert.equal(before.frameNumber, 0);
    await writeFile(`${statePath}.cmd.tmp`, "animate");
    await rename(`${statePath}.cmd.tmp`, `${statePath}.cmd`);
    const updated = await until(
      (state) => state.animating && state.frameNumber >= 3,
      "independent value changes after image",
    );
    const x = (button.x + button.width / 2 - bounds.x) * sx;
    const y = (button.y + button.height / 2 - bounds.y) * sy;
    assert.ok(x >= 0 && x < width && y >= 0 && y < height);
    await call("macos_click", { observationId: screenshot.captureId, x, y });
    const after = await until(
      (state) => state.clicks === 1,
      "one click from unchanged layout",
    );
    assertUserFocusKept(focus, "volatile status coordinate input");
    Object.assign(evidence, {
      outcome: "passed",
      before,
      updated,
      after,
      x,
      y,
      windowId: initial.windowId,
    });
  } catch (error) {
    failure = { error };
    Object.assign(evidence, { outcome: "failed", failure: String(error) });
  } finally {
    try {
      if (fixture) {
        evidence.fixtureExited = false;
        await stopFixture(fixture);
        evidence.fixtureExited = true;
      }
    } catch (error) {
      Object.assign(evidence, {
        outcome: "failed",
        cleanupFailure: String(error),
      });
      failure ??= { error };
    }
    try {
      await writeFile(
        resolve(artifact, "result.json"),
        JSON.stringify(evidence, null, 2),
      );
    } catch (error) {
      failure ??= { error };
      try {
        process.stderr.write(
          `volatile fixture result write failed: ${String(error)}\n`,
        );
      } catch {}
    }
  }
  if (failure) throw failure.error;
  return evidence;
}
