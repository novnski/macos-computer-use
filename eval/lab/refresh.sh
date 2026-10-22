#!/bin/bash
# File-level recovery for the ONE benchmark guest. This is not an OS snapshot/revert.
# Never restores TCC, SSH, keychains, the OS, installed toolchains or the staged product.
set -euo pipefail
[[ $(sysctl -n hw.model) == VirtualMac* && $(id -un) == admin ]] || {
  echo 'Refusing refresh outside the admin lab guest' >&2; exit 1;
}
baseline="$HOME/.mcu-baseline"
paths=(Desktop Documents Downloads Pictures Music Movies Library/Preferences
  Library/Containers Library/Group\ Containers Library/Application\ Support/Google
  Library/Application\ Support/Code)
case "${1:-}" in
capture)
  [[ ! -e "$baseline" ]] || { echo 'Baseline exists; never overwrite it with task-mutated state' >&2; exit 1; }
  staging="$HOME/.mcu-baseline-new"
  [[ ! -e "$staging" ]] || { echo 'Incomplete capture exists; inspect it first' >&2; exit 1; }
  mkdir "$staging"
  present=()
  for path in "${paths[@]}"; do
    [[ ! -L "$HOME/$path" ]] || { echo "Refusing symlink: $path" >&2; exit 1; }
    [[ ! -e "$HOME/$path" ]] || present+=("$path")
  done
  printf '%s\n' "${present[@]}" > "$staging/paths"
  # A small settings/document archive and ONE compressed application installer cache.
  # Container roots carry large macOS metadata. File templates need data/modes, not AppleDouble
  # or ACL blobs (older guest libarchive cannot reliably read those large special headers).
  tar --no-mac-metadata --no-xattrs --no-acls -cf - --exclude '*/Caches' --exclude '*/cache' --exclude '*secure-control-center*' -C "$HOME" "${present[@]}" | gzip -1 > "$staging/home.tar.gz"
  sudo -n tar --no-mac-metadata --no-xattrs --no-acls -cf - -C / Applications | gzip -1 > "$staging/apps.tar.gz"
  tar -tzf "$staging/home.tar.gz" >/dev/null
  tar -tzf "$staging/apps.tar.gz" >/dev/null
  (cd "$staging" && shasum -a 256 home.tar.gz apps.tar.gz > SHA256SUMS)
  ls /Applications /Applications/Utilities /System/Applications /System/Applications/Utilities 2>/dev/null | md5 > "$staging/apps.md5"
  ls -1A /Applications > "$staging/apps.list"
  sw_vers > "$staging/os.txt"
  mv "$staging" "$baseline"
  du -sh "$baseline"
  ;;
restore|settings)
  [[ -d "$baseline" && ! -L "$baseline" ]] || { echo 'Capture a verified baseline first (lab baseline)' >&2; exit 1; }
  if [[ "$1" == restore ]]; then
    (cd "$baseline" && shasum -a 256 -c SHA256SUMS)
  else
    (cd "$baseline" && head -1 SHA256SUMS | shasum -a 256 -c -)
  fi
  killall cfprefsd 2>/dev/null || true
  staging=$(mktemp -d "$HOME/.mcu-home-repair.XXXXXX")
  tar -xzf "$baseline/home.tar.gz" -C "$staging"
  for path in "${paths[@]}"; do
    [[ ! -L "$HOME/$path" ]] || { echo "Refusing symlink: $path" >&2; exit 1; }
    if [[ -d "$staging/$path" ]]; then
      mkdir -p "$HOME/$path"
      # macOS owns protected secure-control-center preferences; preserve them, like TCC.
      rsync -a --delete --exclude '*secure-control-center*' "$staging/$path/" "$HOME/$path/"
    else
      rm -rf -- "$HOME/$path"
    fi
  done
  rm -rf -- "$staging"
  current=$(ls /Applications /Applications/Utilities /System/Applications /System/Applications/Utilities 2>/dev/null | md5)
  if [[ "$1" == restore && "$current" != "$(cat "$baseline/apps.md5")" ]]; then
    [[ -f "$baseline/apps.list" ]] || { echo 'Missing baseline app catalog; stop and inspect' >&2; exit 1; }
    while IFS= read -r name; do
      [[ "$name" != */* && "$name" != . && "$name" != .. ]] || exit 1
      if ! grep -Fqx -- "$name" "$baseline/apps.list"; then
        sudo -n rm -rf -- "/Applications/$name"
      fi
    done < <(ls -1A /Applications)
    missing=()
    while IFS= read -r name; do
      [[ "$name" != */* && "$name" != . && "$name" != .. ]] || exit 1
      [[ -e "/Applications/$name" ]] || missing+=("Applications/$name")
    done < "$baseline/apps.list"
    # Stream only missing applications out of the one installer archive: never unpack 18 GB
    # into a second staging tree merely to repair a small deleted app.
    if [[ ${#missing[@]} -gt 0 ]]; then
      sudo -n tar -xzf "$baseline/apps.tar.gz" -C / "${missing[@]}"
    fi
  fi
  restored=$(ls /Applications /Applications/Utilities /System/Applications /System/Applications/Utilities 2>/dev/null | md5)
  [[ "$restored" == "$(cat "$baseline/apps.md5")" ]] || {
    echo 'Application inventory still differs from the verified baseline; stopping' >&2; exit 1;
  }
  echo 'Restored bounded user/app state in place; reboot and verify readiness before testing.'
  ;;
*) echo 'usage: refresh.sh capture|restore|settings' >&2; exit 2 ;;
esac
