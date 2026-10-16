import { execFileSync } from "node:child_process";

/**
 * Signs a test fixture or helper with the same identity as the build. Ad-hoc signed binaries can
 * make syspolicyd reject them and macOS show the user a "could not verify … free of malware"
 * alert, so suites never sign with "-". Verifies the result strictly before anything runs it.
 */
let identity: string | undefined;
function signingIdentity(): string {
  if (identity) return identity;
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
