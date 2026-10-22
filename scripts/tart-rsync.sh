#!/bin/sh
# Internal rsync remote shell: binary stdin/stdout through the public Tart Guest Agent, no network.
set -eu
vm="$1"
case "$vm" in mcu-macos-14|mcu-macos-15|mcu-macos-26|mcu-macos-27) ;; *) exit 2 ;; esac
shift
# rsync generates and quotes this server command, as it does for an SSH remote shell.
exec tart exec -i "$vm" /bin/sh -c "$*"
