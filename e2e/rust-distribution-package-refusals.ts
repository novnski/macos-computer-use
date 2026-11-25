// Every refusal must come from the package inventory: a broken signature alone proves nothing, so
// the control and the validly signed variant separate the two checks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import {
  helper,
  type packageHarness,
  sha256,
} from "./rust-distribution-package-support.js";
import { signForTests } from "./sign.js";

export async function checkRefusals({
  candidate,
  signedIncomplete,
  work,
  home,
  mcu,
  count,
  checks,
}: {
  candidate: string;
  signedIncomplete: string;
  work: string;
  home: string;
  mcu: ReturnType<typeof packageHarness>["mcu"];
  count: () => Promise<number>;
  checks: string[];
}) {
  // Refusals. Each variant names the inventory problem, not a broken signature.
  const invalidDestination = resolve(home, "Refused/Destination.app");
  const installRefused = async (
    name: string,
    change: (app: string) => Promise<void>,
  ) => {
    const variant = resolve(work, "variants", `${name}.app`);
    await mkdir(resolve(work, "variants"), { recursive: true });
    await cp(candidate, variant, { recursive: true, verbatimSymlinks: true });
    await change(variant);
    const before = await count();
    const { error } = await mcu(
      resolve(candidate, "Contents/MacOS/mcu"),
      ["install", variant, "--destination", invalidDestination],
      1,
    );
    assert.equal(
      error?.code,
      "package_incomplete",
      `${name}: ${JSON.stringify(error)}`,
    );
    assert.equal(
      existsSync(invalidDestination),
      false,
      `${name} installed nothing`,
    );
    assert.equal(await count(), before, `${name} changed no fixture state`);
    await rm(variant, { recursive: true });
  };
  const editManifest = async (
    app: string,
    change: (value: { resources: { path: string }[] }) => void,
  ) => {
    const path = resolve(app, "Contents/Resources/rust-build-manifest.json");
    const value = JSON.parse(await readFile(path, "utf8"));
    change(value);
    await writeFile(path, JSON.stringify(value));
  };
  const removed = [
    "Contents/MacOS/mcu-server",
    `${helper}/Contents/MacOS/macos-computer-use-scripts`,
    "Contents/Resources/mcp/skills/macos-computer-use/SKILL.md",
  ];
  for (const path of removed)
    await installRefused(`missing-${path.split("/").pop()}`, (app) =>
      unlink(resolve(app, path)),
    );
  await installRefused("wrong-mode", (app) =>
    chmod(resolve(app, "Contents/MacOS/mcu-gateway"), 0o644),
  );
  await installRefused("stale-extra", (app) =>
    writeFile(resolve(app, "Contents/Resources/mcp/skills/stale.js"), "stale"),
  );
  await installRefused("declared-javascript", async (app) => {
    const path = "Contents/Resources/mcp/skills/macos-computer-use/extra.MJS";
    const bytes = Buffer.from("export {};");
    await writeFile(resolve(app, path), bytes, { mode: 0o644 });
    const resource = {
      path,
      role: "skill",
      kind: "file",
      mode: 0o644,
      bytes: bytes.length,
      sha256: sha256(bytes),
    };
    await editManifest(app, (value) => value.resources.push(resource));
  });
  await installRefused("altered-helper", (app) =>
    appendFile(
      resolve(app, `${helper}/Contents/MacOS/macos-computer-use-scripts`),
      "x",
    ),
  );
  await installRefused("duplicate-path", (app) =>
    editManifest(app, (value) => {
      value.resources.push(value.resources[0] as { path: string });
    }),
  );
  await installRefused("escaping-path", (app) =>
    editManifest(app, (value) => {
      (value.resources[0] as { path: string }).path = "Contents/../../escape";
    }),
  );
  await installRefused("no-inventory", (app) =>
    editManifest(app, (value) => {
      delete (value as { resources?: unknown }).resources;
    }),
  );
  checks.push(
    "missing, wrong-mode, stale, altered, duplicate and escaping packages refused by inventory",
  );
  // Control: an intact file set reaches the signature check, which still refuses ad-hoc code.
  const adhoc = resolve(work, "variants/adhoc.app");
  await cp(candidate, adhoc, { recursive: true });
  signForTests(adhoc);
  const adhocInstall = await mcu(
    resolve(candidate, "Contents/MacOS/mcu"),
    ["install", adhoc, "--destination", invalidDestination],
    1,
  );
  assert.notEqual(
    adhocInstall.error?.code,
    "package_incomplete",
    "Control: inventory is intact",
  );
  await rm(adhoc, { recursive: true });
  // A valid same-signer signature must not admit an incomplete build.
  assert.ok(
    existsSync(signedIncomplete),
    `Prepare ${signedIncomplete} on the host`,
  );
  execFileSync("codesign", [
    "--verify",
    "--deep",
    "--strict",
    signedIncomplete,
  ]);
  const sealedIncomplete = await mcu(
    resolve(candidate, "Contents/MacOS/mcu"),
    ["install", signedIncomplete, "--destination", invalidDestination],
    1,
  );
  assert.equal(sealedIncomplete.error?.code, "package_incomplete");
  checks.push(
    "validly signed incomplete bundle refused; ad-hoc control refused by signature",
  );
}
