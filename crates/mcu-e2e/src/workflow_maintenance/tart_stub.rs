//! A Tart test double for the rescue scenarios. `exec` runs the guest half on this
//! machine: the shared exchange path maps to the scenario's host out folder, and
//! the command gets a clean environment, as `tart exec` gives a guest command.
use anyhow::{Result, ensure};
use std::{fs, path::Path};

pub(super) const VM: &str = "mcu-macos-27";

// Calls are logged as fields ended by U+001F in a record ended by U+001E, written
// at once, so a multi-line guest script and a concurrent detached `run` stay apart.
pub(super) const SCRIPT: &str = r#"#!/bin/zsh -f
vm=mcu-macos-27
record=
for word in "$@"; do record+="$word"$'\x1f'; done
print -rn -- "$record"$'\x1e' >> "$STUB_TART_LOG" || exit 98
case "$1" in
list)
  print -r -- '[{"Name":"'$vm'","State":"'"$(<"$STUB_TART_STATE")"'"}]' ;;
run)
  print -rn -- running > "$STUB_TART_STATE" ;;
stop)
  print -rn -- stopped > "$STUB_TART_STATE" ;;
exec)
  [[ "$2" == "$vm" && "$3" == /bin/zsh && "$4" == -lc ]] || exit 99
  [[ "$(<"$STUB_TART_STATE")" == running ]] || exit 1
  shared='/Volumes/My Shared Files/out'
  script=${5//$shared/$STUB_OUT}
  /usr/bin/env -i HOME="$STUB_GUEST_HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/zsh -lc "$script"
  code=$?
  if [[ $code == 0 && "$STUB_CORRUPT_EXPORT" == 1 && ( "$script" == *'dist/mcu-dev artifacts export'* || "$script" == *'vm-artifacts.ts export'* ) ]]; then
    # Exported objects are read-only; this fault injection stands in for later corruption.
    prefixes=("$STUB_OUT"/_artifact-objects/*(N))
    [[ -n "$prefixes[1]" && -d "$prefixes[1]" ]] || exit 97
    blobs=("$prefixes[1]"/*(N))
    [[ -n "$blobs[1]" && -f "$blobs[1]" ]] || exit 97
    /bin/chmod 644 "$blobs[1]" && print -rn -- corrupt >> "$blobs[1]" || exit 97
  fi
  exit $code ;;
*)
  exit 99 ;;
esac
"#;

pub(super) fn calls(log: &Path) -> Result<Vec<Vec<String>>> {
    fs::read_to_string(log)?
        .split('\x1e')
        .filter(|record| !record.is_empty())
        .map(|record| {
            let mut fields: Vec<String> = record.split('\x1f').map(str::to_owned).collect();
            ensure!(
                fields.pop().is_some_and(|rest| rest.is_empty()),
                "torn Tart call record"
            );
            Ok(fields)
        })
        .collect()
}

/// Every call that would start, stop or enter the guest.
pub(super) fn managed(calls: &[Vec<String>]) -> Vec<&str> {
    calls
        .iter()
        .filter_map(|call| call.first())
        .map(String::as_str)
        .filter(|kind| *kind != "list")
        .collect()
}
