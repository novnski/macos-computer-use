// Host-only staging inputs. Runtime measurements execute later inside the one existing guest.
// The native developer tool verifies the frozen baseline, the candidate's provenance and the
// evidence receipts. This is the coordinator's call into it.
import { resolve } from "node:path";
import type { verifyFrozenBaseline } from "./frozen-legacy-baseline.js";

type Digest = { sha256: string; bytes: number };
type Stage = {
  copies: { from: string; to: string }[];
  environment: Record<string, string>;
  baseline: {
    manifest: Awaited<ReturnType<typeof verifyFrozenBaseline>>["manifest"];
    root: string;
    manifestDigest: Digest;
    app: string;
    main: Digest;
    inventorySha256: string;
  };
  temporary: string;
};

export async function performanceStage(
  root: string,
  guestRoot: string,
  includePerformance: boolean,
) {
  // The caller's environment and working directory select the inputs, as they always have.
  const stage = async (...args: string[]) => {
    const child = Bun.spawn(
      [
        resolve(import.meta.dir, "mcu-dev"),
        "performance-stage",
        "--source-checkout",
        root,
        ...args,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0)
      throw new Error(stderr.trimEnd() || `performance-stage exited ${code}`);
    return stdout;
  };
  const { temporary, ...staged }: Stage = JSON.parse(
    await stage(
      "--guest-root",
      guestRoot,
      ...(includePerformance ? ["--include-performance"] : []),
    ),
  );
  return {
    ...staged,
    cleanup: async () => {
      await stage("--cleanup", temporary);
    },
  };
}
