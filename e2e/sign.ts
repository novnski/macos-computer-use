import { execFileSync } from "node:child_process";

/**
 * Signs a test fixture or helper with the same identity as the build. Ad-hoc signed binaries can
 * make syspolicyd reject them and macOS show the user a "could not verify … free of malware"
 * alert, so physical-host suites require certificate signing. Disposable VM runs have an explicit
 * hypervisor-checked exception. Verifies the result strictly before anything runs it.
 */
let identity: string | undefined;
function signingIdentity(): string {
  if (identity) return identity;
  // Disposable Tart guests have no developer private keys. Explicit VM runs may sign fixtures
  // ad-hoc, but only after checking the OS hypervisor flag; this exception never applies on the
  // user's physical Mac or to the distributable worker built by scripts/build.ts.
  if (process.env.MACOS_COMPUTER_USE_E2E_VM === "1") {
    const virtualized = execFileSync(
      "/usr/sbin/sysctl",
      ["-n", "kern.hv_vmm_present"],
      { encoding: "utf8" },
    ).trim();
    if (virtualized !== "1")
      throw new Error(
        "VM fixture signing is permitted only inside a virtual machine.",
      );
    identity = "-";
    return identity;
  }
  const listed = execFileSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    { encoding: "utf8" },
  );
  const found = [
    ...listed.matchAll(
      /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
    ),
  ].map((match) => match[1]);
  const chosen =
    process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY ??
    (found.length === 1 ? found[0] : undefined);
  if (!chosen || chosen === "-")
    throw new Error(
      "Test fixtures need the build's signing identity: set MACOS_COMPUTER_USE_SIGNING_IDENTITY from security find-identity -v -p codesigning (ad-hoc is refused).",
    );
  identity = chosen;
  return chosen;
}

export function signForTests(path: string): void {
  execFileSync(
    "codesign",
    ["--force", "--sign", signingIdentity(), "--timestamp=none", path],
    { stdio: "pipe" },
  );
  execFileSync("codesign", ["--verify", "--strict", path], { stdio: "pipe" });
}
