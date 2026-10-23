// Reset only the test VM checkout's generated artifacts before each run invocation.
// Artifact-sharing suites (rust-action-perf-main + rust-action-perf) must run in one invocation.
export function fresh(
  guest: (script: string) => string,
  guestRepo: string,
  reportPath: string,
) {
  if (guestRepo !== "~/macos-computer-use")
    throw new Error(
      "unexpected guest repository path; refusing artifact cleanup",
    );
  if (
    !/^\/Volumes\/My Shared Files\/out\/[0-9T-]+Z\/lifecycle-pre-fresh\.json$/.test(
      reportPath,
    )
  )
    throw new Error(
      "unexpected pre-fresh evidence path; refusing artifact cleanup",
    );
  guest(
    `test ! -L "$HOME/macos-computer-use" && cd ${guestRepo} && test "$(pwd -P)" = "$(cd "$HOME" && pwd -P)/macos-computer-use" && { test ! -e ./artifacts/.vm-export-pending || { echo 'Unexported artifacts retained; export them before another run' >&2; exit 1; }; } && MACOS_COMPUTER_USE_E2E_VM=1 "$HOME/vm-tools/bun/bun" e2e/rust-system-lifecycle-prefresh.ts '${reportPath}' && /bin/rm -rf -- ./artifacts && /bin/mkdir -- ./artifacts && /usr/bin/touch ./artifacts/.vm-export-pending && /bin/sync`,
  );
}
