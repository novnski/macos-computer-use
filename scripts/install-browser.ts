import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const manifest = JSON.parse(
  await readFile(resolve(root, "extension/manifest.json"), "utf8"),
);
const extensionId = [
  ...createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest()
    .subarray(0, 16),
]
  .map((value) => String.fromCharCode(97 + (value >> 4), 97 + (value & 15)))
  .join("");
const node = Bun.which("node");
if (!node) throw new Error("Node.js is required");
const launcher = resolve(root, "build/browser-native-host");
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
await writeFile(
  launcher,
  `#!/bin/sh\nexec ${quote(node)} ${quote(resolve(root, "dist/browser-host.js"))} "$@"\n`,
  { mode: 0o755 },
);
await chmod(launcher, 0o755);
const directory = resolve(
  homedir(),
  "Library/Application Support/Google/Chrome/NativeMessagingHosts",
);
await mkdir(directory, { recursive: true });
const destination = resolve(directory, "dev.novnski.macos_computer_use.json");
const old = await readFile(destination, "utf8").catch(() => null);
if (old && JSON.parse(old).path !== launcher)
  throw new Error(
    "A different macOS Computer Use native host already exists; refusing to overwrite it.",
  );
await writeFile(
  destination,
  `${JSON.stringify(
    {
      name: "dev.novnski.macos_computer_use",
      description: "Independent macOS Computer Use MCP browser bridge",
      path: launcher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);
const setupDirectory = resolve(
  homedir(),
  "Library/Application Support/macOS Computer Use MCP",
);
await mkdir(setupDirectory, { recursive: true, mode: 0o700 });
await writeFile(
  resolve(setupDirectory, "browser-setup.json"),
  JSON.stringify({
    extensionId,
    extensionPath: resolve(root, "dist/extension"),
    nativeHost: destination,
  }),
  { mode: 0o600 },
);
console.log(
  JSON.stringify({
    nativeHost: destination,
    extensionId,
    loadUnpacked: resolve(root, "dist/extension"),
  }),
);
