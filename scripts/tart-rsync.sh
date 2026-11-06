#!/bin/sh
# Internal rsync remote shell: binary stdin/stdout through the public Tart Guest Agent, no network.
set -eu
vm="$1"
[ "$vm" = mcu-macos-27 ] || exit 2
shift
# rsync generates and quotes this server command, as it does for an SSH remote shell.
exec tart exec -i "$vm" /bin/sh -c "$*"
