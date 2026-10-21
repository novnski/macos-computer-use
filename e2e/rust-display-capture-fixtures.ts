// VM-only native fixture support. The suite verifies its hypervisor boundary before calling this.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { eventually } from "./rust-capture-readiness.js";
import { signForTests } from "./sign.js";

export const root = resolve(import.meta.dir, "..");
export type Fixture = {
  process: BackgroundApp;
  bundle: string;
  state: string;
  windowId: number;
};

export class DisplayCaptureHarness {
  fixtures: Fixture[] = [];
  clients: Client[] = [];
  binaries = new Map<string, string>();
  readonly privateDirectory: string;
  readonly domain = `dev.novnski.macos-computer-use.display.e2e.${process.pid}`;
  constructor(readonly artifact: string) {
    this.privateDirectory = resolve(artifact, "private");
  }

  async fixture(
    bundle: string,
    args: string[] = [],
    source = "e2e/CapturePrivacyFixture.swift",
  ): Promise<Fixture> {
    await mkdir(this.privateDirectory, { recursive: true, mode: 0o700 });
    let compiled = this.binaries.get(source);
    if (!compiled) {
      compiled = resolve(
        this.privateDirectory,
        `fixture-${this.binaries.size}`,
      );
      execFileSync(
        "xcrun",
        [
          "swiftc",
          "-swift-version",
          "5",
          "-framework",
          "AppKit",
          source,
          "-o",
          compiled,
        ],
        { cwd: root, stdio: "inherit" },
      );
      this.binaries.set(source, compiled);
    }
    const app = resolve(
      this.privateDirectory,
      `Fixture-${this.fixtures.length}.app`,
    );
    const binary = resolve(app, "Contents/MacOS/fixture");
    const state = resolve(
      this.privateDirectory,
      `state-${this.fixtures.length}.json`,
    );
    await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
    await copyFile(compiled, binary);
    await writeFile(
      resolve(app, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleName</key><string>Display Fixture ${this.fixtures.length}</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
    );
    signForTests(app);
    const process = await launchInBackground(app, [state, ...args], async () =>
      existsSync(state)
        ? (JSON.parse(await readFile(state, "utf8")) as { pid: number }).pid
        : undefined,
    );
    const data = JSON.parse(await readFile(state, "utf8")) as {
      windowNumber?: number;
      compositorReady?: boolean;
    };
    const fixture = {
      process,
      bundle,
      state,
      windowId: data.windowNumber ?? 0,
    };
    this.fixtures.push(fixture);
    if (data.compositorReady !== undefined) {
      await eventually(
        async () =>
          (
            JSON.parse(await readFile(state, "utf8")) as {
              compositorReady?: boolean;
            }
          ).compositorReady === true,
        "fixture did not reach the on-screen Quartz list",
      );
    }
    return fixture;
  }

  async settings(value: Record<string, unknown>) {
    const input = resolve(this.privateDirectory, "settings.json");
    const plist = resolve(this.privateDirectory, "settings.plist");
    await writeFile(input, JSON.stringify(value));
    execFileSync("plutil", ["-convert", "xml1", "-o", plist, input]);
    execFileSync("defaults", ["import", this.domain, plist]);
  }

  async client(protectedBundle?: string) {
    const connection = new Client({
      name: "rust-display-capture-e2e",
      version: "1",
    });
    this.clients.push(connection);
    await connection.connect(
      new StdioClientTransport({
        command: resolve(root, "dist/mcu-server"),
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
          MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
          MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN: this.domain,
          MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS: protectedBundle ?? "",
          MACOS_COMPUTER_USE_TRACE_FILE: resolve(
            this.privateDirectory,
            "trace.jsonl",
          ),
          MACOS_COMPUTER_USE_LOG_STDERR: "0",
          MACOS_COMPUTER_USE_SUITE: "rust-display-capture",
        },
      }),
    );
    return connection;
  }

  async close() {
    for (const client of this.clients) await client.close().catch(() => {});
    for (const fixture of this.fixtures) fixture.process.kill();
    await Promise.all(this.fixtures.map((fixture) => fixture.process.exited));
    try {
      execFileSync("defaults", ["delete", this.domain], { stdio: "ignore" });
    } catch {
      /* An early failure can precede isolated settings creation. */
    }
  }
}

export type Box = { x: number; y: number; width: number; height: number };
export type DisplayMetadata = {
  display: {
    displayId: number;
    frame: Box;
    scaleX: number;
    scaleY: number;
    rotationDegrees: number;
  };
  pixelWidth: number;
  pixelHeight: number;
  windows: {
    windowId: number;
    app: { pid: number; bundleId?: string };
    frame: Box;
    redactedRegions: Box[];
  }[];
  excludedWindows: number;
  redactions: number;
  captureEngine: string;
  background: string;
  confirmation: string;
};

export function displayImage(
  reply: Awaited<ReturnType<Client["callTool"]>>,
  fixtures: Fixture[],
) {
  assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
  const text = reply.content.find((item) => item.type === "text");
  const image = reply.content.find((item) => item.type === "image");
  assert.ok(
    text && image,
    "display capture returns explicit metadata and one image",
  );
  const metadata = JSON.parse(text.text) as DisplayMetadata;
  // Verify ownership before decoding/saving any returned display image.
  for (const window of metadata.windows)
    assert.ok(
      fixtures.some(
        (fixture) =>
          fixture.process.pid === window.app.pid &&
          fixture.bundle === window.app.bundleId,
      ),
      "refuse non-fixture display pixels",
    );
  const png = Buffer.from(image.data, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  return { metadata, png };
}
