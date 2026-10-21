import { execFileSync } from "node:child_process";

// Probe the same per-UID lock used by native actions without issuing another action. This lets
// cancellation E2Es distinguish visible input cleanup from the later terminal lock handoff.
export async function actionLockAvailable() {
  try {
    return (
      execFileSync(
        "/usr/bin/python3",
        [
          "-c",
          [
            "import fcntl, os",
            "p=f'/private/tmp/macos-computer-use-rust-action-{os.getuid()}.lock'",
            "f=open(p,'a+b')",
            "fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)",
            "print('available')",
          ].join(";"),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim() === "available"
    );
  } catch {
    return false;
  }
}
