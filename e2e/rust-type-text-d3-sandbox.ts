// A real entitlement-bearing VM fixture proves sandbox detection before preference writes.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { launchInBackground } from "./focus-guard.js";
import { stopBackgroundApp } from "./rust-type-text-d2-cleanup.js";
import {
  callText,
  eventually,
  observe,
  requireTrue,
  resultText,
} from "./rust-type-text-d2-core.js";
import {
  type preferences,
  sameDomain,
} from "./rust-type-text-d3-preferences.js";
import { signForTests } from "./sign.js";

type Context = {
  root: string;
  artifact: string;
  privateDirectory: string;
  journalDirectory: string;
  prefs: ReturnType<typeof preferences>;
  client: Client;
  submitted: string[];
  assertGlobalUnchanged: () => void;
  check: (
    name: string,
    body: () => Promise<Record<string, unknown>>,
  ) => Promise<void>;
};

export async function runD3Sandbox(h: Context) {
  await h.check("sandboxed_target_refuses_preference_suspension", async () => {
    const domain =
      "dev.novnski.macos-computer-use.fixture.rust-type-text-d3.sandbox";
    const app = resolve(h.artifact, "D3 Sandboxed Fixture.app");
    const macos = resolve(app, "Contents/MacOS");
    const binary = resolve(macos, "fixture");
    const statePath = resolve(h.privateDirectory, "sandbox-state.json");
    const entitlements = resolve(
      h.privateDirectory,
      "sandbox-entitlements.plist",
    );
    await mkdir(macos, { recursive: true });
    await copyFile(
      resolve(
        h.artifact,
        "Rust Type Text D3 Fixture.app/Contents/MacOS/rust-type-text-d3-fixture",
      ),
      binary,
    );
    await writeFile(
      resolve(app, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${domain}</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleName</key><string>D3 Sandboxed Fixture</string></dict></plist>`,
    );
    await writeFile(
      entitlements,
      `<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.app-sandbox</key><true/><key>com.apple.security.temporary-exception.files.absolute-path.read-write</key><array><string>${h.privateDirectory}/</string></array></dict></plist>`,
      { mode: 0o600 },
    );
    signForTests(app);
    execFileSync(
      "codesign",
      // check-test-fixtures: the entry suite verifies this is a disposable VM before any signing.
      ["--force", "--sign", "-", "--entitlements", entitlements, app],
      { stdio: "pipe" },
    );
    execFileSync("codesign", ["--verify", "--strict", app], { stdio: "pipe" });
    const signed = execFileSync(
      "codesign",
      ["-d", "--entitlements", "-", app],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    requireTrue(
      signed.includes("com.apple.security.app-sandbox"),
      "sandbox fixture entitlement missing",
    );
    h.prefs.seed(domain);
    const before = h.prefs.read(domain);
    const read = async () =>
      JSON.parse(await readFile(statePath, "utf8")) as {
        pid: number;
        commandRevision: number;
        focusTag: string;
      };
    const fixture = await launchInBackground(app, [statePath], async () =>
      existsSync(statePath) ? (await read()).pid : undefined,
    );
    try {
      const revision = (await read()).commandRevision;
      await writeFile(statePath + ".cmd", "focus follow", { mode: 0o600 });
      await eventually(
        read,
        (state) =>
          state.commandRevision > revision && state.focusTag === "follow",
        "sandbox fixture focus",
      );
      const containerFile = resolve(
        homedir(),
        "Library/Containers",
        domain,
        "Data/Library/Preferences",
        domain + ".plist",
      );
      const containerSnapshot = () =>
        readFile(containerFile)
          .then((bytes) => bytes.toString("hex"))
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
      const containerBefore = await containerSnapshot();
      await writeFile(
        resolve(h.privateDirectory, "sandbox-preferences-before.json"),
        JSON.stringify({ domain: before, containerHex: containerBefore }) +
          "\n",
        { mode: 0o600 },
      );
      const gateRevision = (await read()).commandRevision;
      await writeFile(statePath + ".cmd", "insert-gate", { mode: 0o600 });
      await eventually(
        read,
        (state) => state.commandRevision > gateRevision,
        "sandbox gate arm",
      );
      const observation = await observe(h.client, domain);
      const text = "D3-SANDBOX-" + Date.now();
      h.submitted.push(text);
      const pending = callText(h.client, observation.observationId, text, {
        text_route: "accessibility",
        disable_substitutions: true,
      })
        .then((reply) => ({ reply }))
        .catch(() => ({ reply: undefined }));
      await eventually(
        async () => existsSync(statePath + ".insert-gate-entered"),
        Boolean,
        "sandbox insert gate not entered",
      );
      h.assertGlobalUnchanged();
      await writeFile(
        resolve(h.privateDirectory, "sandbox-preferences-during.json"),
        JSON.stringify({
          domain: h.prefs.read(domain),
          containerHex: await containerSnapshot(),
        }) + "\n",
        { mode: 0o600 },
      );
      requireTrue(
        sameDomain(h.prefs.read(domain), before),
        "sandboxed target changed app preferences during dispatch",
      );
      requireTrue(
        (await containerSnapshot()) === containerBefore,
        "sandboxed target changed container preferences during dispatch",
      );
      const journals = existsSync(h.journalDirectory)
        ? await readdir(h.journalDirectory)
        : [];
      requireTrue(
        !journals.some(
          (name) => name.startsWith(domain + "-") && name.endsWith(".json"),
        ),
        "sandboxed target created a substitution journal",
      );
      await writeFile(statePath + ".insert-gate-release", "", { mode: 0o600 });
      const { reply } = await pending;
      h.assertGlobalUnchanged();
      requireTrue(reply, "sandbox typing returned no result");
      await writeFile(
        resolve(h.privateDirectory, "sandbox-preferences-after.json"),
        JSON.stringify({
          domain: h.prefs.read(domain),
          containerHex: await containerSnapshot(),
        }) + "\n",
        { mode: 0o600 },
      );
      const result = JSON.parse(resultText(reply)) as {
        substitutions?: { suspension?: string };
      };
      requireTrue(
        result.substitutions?.suspension === "unavailable_sandboxed",
        "sandbox target falsely claimed suspension",
      );
      requireTrue(
        (await containerSnapshot()) === containerBefore,
        "sandboxed target changed container preferences",
      );
      requireTrue(
        sameDomain(h.prefs.read(domain), before),
        "sandboxed target changed its ordinary app domain",
      );
      return {
        sandboxEntitlementVerified: true,
        suspension: "unavailable_sandboxed",
        appDomainUnchanged: true,
        containerUnchanged: true,
        noSuspensionJournal: true,
      };
    } finally {
      await writeFile(statePath + ".insert-gate-release", "", { mode: 0o600 });
      await stopBackgroundApp(fixture, "D3 sandbox fixture");
    }
  });
}
