// Proof that a suite showed the user nothing: no permission, security or Gatekeeper window from the
// system agents macOS uses for them, no setup or other normal window from the worker, and the
// worker and fixture never in front. The agents come from ProtectedSystemUI in
// native/Blockers.swift (one list, read at run time). Watching needs no permission.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type WatchedWindow = {
  kind: "protected" | "watched";
  pid: number;
  bundleId: string;
  executable: string;
  owner: string;
  layer: number;
  width: number;
  height: number;
  at: string;
};
export type PromptWatch = {
  stop(): Promise<{
    /** Windows of permission/security agents: any one of these reached the user's screen. */
    prompts: WatchedWindow[];
    /**
     * Windows of watched apps below the menu-bar layer and at least 300×200 points: the worker's
     * setup window or its Settings helper panel. The agent cursor is also a layer-0 window (ordered
     * just above the target window) but about 100×55, so it is listed with the other windows.
     */
    setupWindows: WatchedWindow[];
    /** Other new windows of watched apps (agent cursor, menu-bar item), for the record. */
    otherWindows: WatchedWindow[];
    frontmost: { bundleId: string; at: string }[];
    started: boolean;
  }>;
};

// Setup is a 580×520 normal window; its Settings helper a 320×250 floating panel (layer 3).
const setupLike = (row: WatchedWindow) =>
  row.layer < 20 && row.width >= 300 && row.height >= 200;

export async function startPromptWatch(
  root: string,
  watched: string[],
): Promise<PromptWatch> {
  const blockers = await readFile(
    resolve(root, "native/Blockers.swift"),
    "utf8",
  );
  const section = blockers.slice(
    blockers.indexOf("enum ProtectedSystemUI"),
    blockers.indexOf("static let systemSettings"),
  );
  const bundles = [...section.matchAll(/"([\w.-]+)": "system_\w+"/g)].map(
    (match) => match[1],
  );
  const executables = [
    ...section.matchAll(/"(\w+)": "com\.apple\.[\w.-]+"/g),
  ].map((match) => match[1]);
  if (bundles.length < 5 || executables.length < 5)
    throw new Error(
      "Could not read ProtectedSystemUI from native/Blockers.swift",
    );
  const binary = resolve(root, "build/prompt-watch");
  const compile = Bun.spawn(
    [
      "xcrun",
      "swiftc",
      "-O",
      "-framework",
      "AppKit",
      resolve(root, "e2e/PromptWatch.swift"),
      "-o",
      binary,
    ],
    {
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (await compile.exited) throw new Error("prompt watcher did not compile");
  const child = Bun.spawn(
    [binary, JSON.stringify({ bundles, executables }), watched.join(",")],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const output = new Response(child.stdout).text();
  return {
    async stop() {
      // Let a window that is just appearing be sampled before stopping.
      await Bun.sleep(600);
      child.stdin.end();
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(3000).then(() => false),
      ]);
      if (!exited) child.kill();
      const rows = (await output)
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as WatchedWindow & {
              event: string;
              bundleId: string;
              at: string;
            },
        );
      const windows = rows.filter((row) => row.event === "window");
      return {
        started: rows.some((row) => row.event === "started"),
        prompts: windows.filter((row) => row.kind === "protected"),
        setupWindows: windows.filter(
          (row) => row.kind === "watched" && setupLike(row),
        ),
        otherWindows: windows.filter(
          (row) => row.kind === "watched" && !setupLike(row),
        ),
        frontmost: rows
          .filter((row) => row.event === "frontmost")
          .map(({ bundleId, at }) => ({ bundleId, at })),
      };
    },
  };
}
