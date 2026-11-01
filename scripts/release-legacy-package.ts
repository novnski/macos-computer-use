// Preserved npm verification stage of the explicit legacy release pipeline.
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { LegacyRun } from "./release-legacy-verify";

export async function packageLegacyRelease(context: {
  run: LegacyRun;
  out: string;
  embedded: string;
  version: string;
  copyRuntime: (destination: string) => Promise<void>;
  setTarball: (path: string) => void;
}) {
  const { run, out, embedded, version, copyRuntime, setTarball } = context;
  const folder = resolve(out, "npm/macos-computer-use");
  await rm(resolve(out, "npm"), { recursive: true, force: true });
  await copyRuntime(folder);
  const listing = JSON.parse(
    (await run(["npm", "pack", "--dry-run", "--json"], { cwd: folder })).stdout,
  )[0] as { files: { path: string; mode: number }[]; size: number };
  const files = listing.files.map((file) => file.path);
  const cliMode =
    listing.files.find((file) => file.path === "dist/cli.js")?.mode ?? 0;
  if (
    !files.includes("dist/cli.js") ||
    !files.includes("dist/server.js") ||
    !files.includes("skills/macos-computer-use/SKILL.md") ||
    !files.includes("dist/extension/manifest.json") ||
    !(cliMode & 0o111) ||
    files.some((file) => /^(src|e2e|native|scripts)\//.test(file))
  )
    throw new Error(`Unexpected package contents: ${files.join(", ")}`);
  const packed = (
    await run(["npm", "pack", "--json", "--pack-destination", out], {
      cwd: folder,
    })
  ).stdout;
  const tarball = resolve(out, JSON.parse(packed)[0].filename);
  setTarball(tarball);
  // From an npx cache the CLI must write the npx form, never the cache path, and refuse to
  // register a browser host there.
  const npx = await mkdtemp(resolve(tmpdir(), "mcu-npx-"));
  try {
    const modules = resolve(npx, "_npx/0123456789abcdef/node_modules");
    await mkdir(modules, { recursive: true });
    await run(["tar", "-xzf", tarball, "-C", modules]);
    await run([
      "mv",
      resolve(modules, "package"),
      resolve(modules, "macos-computer-use"),
    ]);
    for (const name of await readdir(resolve(embedded, "node_modules")))
      if (!name.startsWith("."))
        await symlink(
          resolve(embedded, "node_modules", name),
          resolve(modules, name),
        );
    const cli = resolve(modules, "macos-computer-use/dist/cli.js");
    const env = { HOME: npx, PATH: process.env.PATH ?? "" };
    const client = JSON.parse(
      (
        await run(
          ["node", cli, "install-client", "codex", "--dry-run", "--json"],
          { env, allowFail: true },
        )
      ).stdout || "{}",
    );
    const launch = client.data?.launch;
    if (
      !launch?.command?.endsWith("/npx") ||
      launch.args?.join(" ") !== `-y macos-computer-use@${version} mcp`
    )
      throw new Error(`npx layout wrote ${JSON.stringify(launch ?? client)}`);
    const browser = await run(["node", cli, "install-browser", "--json"], {
      env,
      allowFail: true,
    });
    if (browser.code !== 1 || !browser.stdout.includes("unstable_install"))
      throw new Error(`install-browser from an npx cache: ${browser.output}`);
  } finally {
    await rm(npx, { recursive: true, force: true });
  }
  return {
    detail: `${tarball} (${listing.files.length} files, ${listing.size} bytes); not published`,
    data: { files },
  };
}
