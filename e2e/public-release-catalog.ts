// The native checker verifies the independently captured legacy catalog and applies the reviewed release changes.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export async function publicReleaseCatalog(root: string) {
  return JSON.parse(
    execFileSync(
      resolve(root, "dist/mcu-dev"),
      ["check-catalog", "--expected"],
      {
        cwd: root,
        encoding: "utf8",
      },
    ),
  ) as Record<string, unknown>[];
}
