// Signing for executables a suite compiles and launches. Ad-hoc code carrying com.apple.provenance
// can make Gatekeeper show "could not verify … free of malware" on the user's screen, so a suite
// signs its fixture with the same certificate identity the build uses for the worker
// (scripts/build.ts: MACOS_COMPUTER_USE_SIGNING_IDENTITY, else the only Apple Development or
// Developer ID identity) and verifies the signature before launching it.
import { execFileSync } from "node:child_process";

/** The build's signing identity, or undefined when none is usable (then launch nothing). */
export function signingIdentity(): string | undefined {
  const configured = process.env.MACOS_COMPUTER_USE_SIGNING_IDENTITY;
  if (configured) return configured === "-" ? undefined : configured;
  const listing = execFileSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    { encoding: "utf8" },
  );
  const identities = [
    ...listing.matchAll(
      /\b([A-F0-9]{40}) "(?:Apple Development|Developer ID Application):[^"\n]+"/g,
    ),
  ].map((match) => match[1] as string);
  return identities.length === 1 ? identities[0] : undefined;
}

/** Signs a bundle or binary with a stable identifier and refuses to continue unless it verifies. */
export function signForLaunch(
  path: string,
  identifier: string,
  identity: string,
): string {
  execFileSync("codesign", [
    "--force",
    "--sign",
    identity,
    "--timestamp=none",
    "--identifier",
    identifier,
    path,
  ]);
  execFileSync("codesign", ["--verify", "--strict", path]);
  const details = execFileSync("codesign", ["-dv", path], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return details;
}
