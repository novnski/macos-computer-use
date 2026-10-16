// Careful edits of other programs' configuration files: read through symlinks, back up the exact
// bytes, refuse concurrent changes and write atomically (docs/features/distribution.md, 20–31).
import { randomBytes } from "node:crypto";
import {
  chmod,
  constants,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { InstallError } from "./layout.js";

export type Action = "create" | "update" | "unchanged";

export type ConfigFile = {
  /** The path the client reads. */
  path: string;
  /** Where the bytes live (the link target for a symlinked config). */
  target: string;
  symlink: boolean;
  exists: boolean;
  text: string;
  mode: number;
};

export async function readConfig(path: string): Promise<ConfigFile> {
  const link = await lstat(path).catch(() => undefined);
  const symlink = link?.isSymbolicLink() ?? false;
  const target = symlink
    ? await realpath(path).catch(async () =>
        // A dangling link: write where it points.
        resolve(dirname(path), await readlink(path)),
      )
    : path;
  const info = await stat(target).catch(() => undefined);
  if (info && !info.isFile())
    throw new InstallError(
      "config_not_a_file",
      `${target} exists and is not a regular file.`,
    );
  return {
    path,
    target,
    symlink,
    exists: !!info,
    text: info ? await readFile(target, "utf8") : "",
    mode: info ? info.mode & 0o777 : 0o600,
  };
}

/** UTC, sortable, safe in file names: 20261016T220500Z. */
export function stamp(date = new Date()): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** Copies the exact current bytes beside the file; never overwrites an earlier backup. */
export async function backup(file: ConfigFile): Promise<string> {
  const base = `${file.target}.mcu-backup-${stamp()}`;
  for (let attempt = 0; ; attempt++) {
    const candidate = attempt ? `${base}-${attempt}` : base;
    try {
      await copyFile(file.target, candidate, constants.COPYFILE_EXCL);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 50)
        throw error;
    }
  }
}

/**
 * Writes `text` in place of `file`: refuses if the file changed since it was read, keeps its mode,
 * writes a temporary sibling and renames it over the target (the symlink itself is untouched).
 */
export async function writeConfig(
  file: ConfigFile,
  text: string,
): Promise<{ backup?: string }> {
  await mkdir(dirname(file.target), { recursive: true });
  const current = await readFile(file.target, "utf8").catch(() => undefined);
  if ((current ?? "") !== file.text || (current !== undefined) !== file.exists)
    throw new InstallError(
      "config_changed_concurrently",
      `${file.path} changed while it was being updated; nothing was written. Run the command again.`,
    );
  const saved = file.exists ? await backup(file) : undefined;
  const temporary = resolve(
    dirname(file.target),
    `.${randomBytes(6).toString("hex")}.mcu-tmp`,
  );
  try {
    await writeFile(temporary, text, { mode: file.mode, flag: "wx" });
    await chmod(temporary, file.mode);
    await rename(temporary, file.target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { backup: saved };
}

/**
 * JSON with comments and trailing commas (VS Code, opencode) to strict JSON. Strings are copied
 * verbatim, so "//" inside a URL is not a comment.
 */
export function stripJsonComments(text: string): {
  json: string;
  lossy: boolean;
} {
  let lossy = false;
  const scan = (
    input: string,
    other: (index: number, out: string[]) => number,
  ): string => {
    const out: string[] = [];
    for (let index = 0; index < input.length; index++) {
      if (input[index] === '"') {
        let end = index + 1;
        while (end < input.length && input[end] !== '"') {
          if (input[end] === "\\") end++;
          end++;
        }
        out.push(input.slice(index, end + 1));
        index = end;
      } else index = other(index, out);
    }
    return out.join("");
  };
  const uncommented = scan(text, (index, out) => {
    if (text[index] === "/" && text[index + 1] === "/") {
      lossy = true;
      const end = text.indexOf("\n", index);
      out.push("\n");
      return end < 0 ? text.length : end;
    }
    if (text[index] === "/" && text[index + 1] === "*") {
      lossy = true;
      const end = text.indexOf("*/", index + 2);
      return end < 0 ? text.length : end + 1;
    }
    out.push(text[index] as string);
    return index;
  });
  const json = scan(uncommented, (index, out) => {
    if (uncommented[index] === ",") {
      let next = index + 1;
      while (/\s/.test(uncommented[next] ?? "")) next++;
      if (uncommented[next] === "}" || uncommented[next] === "]") {
        lossy = true;
        return index;
      }
    }
    out.push(uncommented[index] as string);
    return index;
  });
  return { json, lossy };
}

/** The original file's indentation and trailing newline, so a rewrite diffs only where it must. */
export function jsonStyle(text: string): { indent: string; newline: boolean } {
  const indent = text.match(/^[{[]\s*\n([ \t]+)\S/)?.[1] ?? "  ";
  return { indent, newline: text === "" || text.endsWith("\n") };
}

export function parseJsonConfig(
  file: ConfigFile,
  force: boolean,
  manual: string,
): Record<string, unknown> {
  if (!file.exists || file.text.trim() === "") return {};
  const { json, lossy } = stripJsonComments(file.text);
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new InstallError(
      "config_parse_error",
      `${file.path} is not valid JSON (${error instanceof Error ? error.message : error}); nothing was changed. Add this by hand:\n${manual}`,
    );
  }
  if (lossy && !force)
    throw new InstallError(
      "config_has_comments",
      `${file.path} has comments or trailing commas that a rewrite would remove; nothing was changed. Add this by hand, or pass --force:\n${manual}`,
    );
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new InstallError(
      "config_shape_unsupported",
      `${file.path} does not contain a JSON object; nothing was changed.`,
    );
  return value as Record<string, unknown>;
}

export function stringifyJson(
  value: unknown,
  style: { indent: string; newline: boolean },
): string {
  return `${JSON.stringify(value, null, style.indent)}${style.newline ? "\n" : ""}`;
}

/** Deep equality for plain JSON values. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || !a || !b || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => key in right && sameJson(left[key], right[key]))
  );
}
