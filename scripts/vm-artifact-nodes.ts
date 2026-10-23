import { dirname, isAbsolute, relative, resolve } from "node:path";
// Persistent IPC inode metadata only; neither export nor restore captures live streams.
export function validateIpcDestination(kind: string, path: string) {
  if (kind === "socket" && Buffer.byteLength(path) >= 104)
    throw new Error(
      "Unix socket restore path too long; choose a shorter destination",
    );
}
export function restoreIpcNode(
  kind: "fifo" | "socket",
  path: string,
  mode: number,
) {
  validateIpcDestination(kind, path);
  const args =
    kind === "fifo"
      ? ["mkfifo", "-m", mode.toString(8), path]
      : [
          "python3",
          "-c",
          "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()",
          path,
        ];
  const made = Bun.spawnSync(args, {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
  });
  if (made.exitCode !== 0)
    throw new Error(`IPC node restore failed: ${made.stderr.toString()}`);
}

export function validateArtifactDestination(
  entry: { path: string; kind: string; target?: string },
  destination: string,
) {
  const path = resolve(destination, entry.path);
  validateIpcDestination(entry.kind, path);
  if (
    entry.kind === "link" &&
    (isAbsolute(entry.target ?? "") ||
      relative(
        destination,
        resolve(destination, dirname(entry.path), entry.target ?? ""),
      ).startsWith(".."))
  )
    throw new Error("unsafe artifact link");
}
