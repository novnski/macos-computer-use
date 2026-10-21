// Reset only the test VM checkout's generated artifacts before each run invocation.
export function fresh(guest: (script: string) => string, guestRepo: string) {
  if (guestRepo !== "~/macos-computer-use")
    throw new Error(
      "unexpected guest repository path; refusing artifact cleanup",
    );
  guest(
    `test ! -L "$HOME/macos-computer-use" && cd ${guestRepo} && test "$(pwd -P)" = "$(cd "$HOME" && pwd -P)/macos-computer-use" && /bin/rm -rf -- ./artifacts && /bin/mkdir -- ./artifacts`,
  );
}
