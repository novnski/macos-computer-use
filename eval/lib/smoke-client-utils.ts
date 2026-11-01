import { spawnSync } from "node:child_process";
export function quiet(
  cmd: string,
  args: string[],
): { code: number; out: string } {
  // Some CLIs print their status on stderr; read both.
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000 });
  return {
    code: result.status ?? 1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}
export function jsonLines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}
export const add = (a?: number, b?: unknown) =>
  typeof b === "number" ? (a ?? 0) + b : a;
