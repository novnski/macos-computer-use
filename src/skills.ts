// `mcu install-skill`: copies skills/macos-computer-use into Claude Code's and Codex's skill
// directories (docs/features/distribution.md, items 32–35).
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { stamp } from "./config-files.js";
import { InstallError, layout } from "./layout.js";

export const skillTargets = ["claude", "codex"] as const;
export type SkillTarget = (typeof skillTargets)[number];
export const skillName = "macos-computer-use";

export function skillsDirectory(target: SkillTarget): string {
  return target === "claude"
    ? resolve(
        process.env.CLAUDE_CONFIG_DIR ?? resolve(homedir(), ".claude"),
        "skills",
      )
    : resolve(process.env.CODEX_HOME ?? resolve(homedir(), ".codex"), "skills");
}

async function files(directory: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = resolve(entry.parentPath, entry.name);
    out.set(relative(directory, path), await readFile(path, "utf8"));
  }
  return out;
}

/** Frontmatter both clients require; a skill without it is silently skipped by them. */
export function skillFrontmatter(text: string): {
  name?: string;
  description?: string;
} {
  const block = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
  const field = (key: string) =>
    block.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim();
  return { name: field("name"), description: field("description") };
}

export type SkillResult = {
  target: SkillTarget;
  directory: string;
  resolvedDirectory: string;
  path: string;
  action: "create" | "update" | "unchanged";
  written: boolean;
  backup?: string;
};

export async function installSkill(
  target: SkillTarget,
  options: { dryRun?: boolean; force?: boolean; source?: string } = {},
): Promise<SkillResult> {
  const source = options.source ?? layout().skill;
  const wanted = await files(source).catch(() => {
    throw new InstallError("skill_missing", `${source} does not exist.`);
  });
  const front = skillFrontmatter(wanted.get("SKILL.md") ?? "");
  if (
    front.name !== skillName ||
    !front.description ||
    front.description.length > 500
  )
    throw new InstallError(
      "skill_invalid",
      `${source}/SKILL.md needs name: ${skillName} and a description of at most 500 characters (Codex's limit).`,
    );
  const directory = skillsDirectory(target);
  // A symlinked skills/ parent (shared skill folders) is followed; its real path is reported.
  const resolvedDirectory = await realpath(directory).catch(() => directory);
  const path = resolve(resolvedDirectory, skillName);
  const link = await lstat(resolve(directory, skillName)).catch(
    () => undefined,
  );
  if (link?.isSymbolicLink() && !options.force)
    throw new InstallError(
      "skill_is_symlink",
      `${resolve(directory, skillName)} is a symlink; nothing was changed. Pass --force to replace the link with a copy (the link is kept as a backup).`,
    );
  const existing = link ? await files(path).catch(() => undefined) : undefined;
  const same =
    existing !== undefined &&
    existing.size === wanted.size &&
    [...wanted].every(([file, text]) => existing.get(file) === text);
  const action = same ? "unchanged" : existing ? "update" : "create";
  const result: SkillResult = {
    target,
    directory,
    resolvedDirectory,
    path,
    action,
    written: false,
  };
  if (options.dryRun || same) return result;
  await mkdir(dirname(path), { recursive: true });
  const staging = `${path}.mcu-incoming-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await cp(source, staging, { recursive: true });
  if (existing) {
    result.backup = `${path}.mcu-backup-${stamp()}`;
    await rename(path, result.backup);
  }
  try {
    await rename(staging, path);
  } catch (error) {
    if (result.backup) await rename(result.backup, path).catch(() => {});
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  result.written = true;
  return result;
}

/** Read-only, for doctor. */
export async function installedSkills() {
  const source = await files(layout().skill).catch(() => undefined);
  return Promise.all(
    skillTargets.map(async (target) => {
      const path = resolve(skillsDirectory(target), skillName);
      const existing = await files(path).catch(() => undefined);
      return {
        target,
        path,
        installed: !!existing,
        current:
          !!existing &&
          !!source &&
          [...source].every(([file, text]) => existing.get(file) === text),
      };
    }),
  );
}
