#!/bin/bash
# Usage: start-nats.sh <name> <conf-file> [keep]    name: hub | edge   (foreground; stop with pkill -f mineos-nats/<name>.conf)
# "keep" keeps the JetStream store (to test a restart); otherwise the store starts empty.
set -euo pipefail
NAME="$1"; CONF="$2"; KEEP="${3:-}"
W=/tmp/mineos-nats
mkdir -p "$W"
STORE="$W/$NAME-store"
[ "$KEEP" = "keep" ] || rm -rf "$STORE"
mkdir -p "$STORE"
sed "s#__STORE__#$STORE#g" "$CONF" > "$W/$NAME.conf"
exec nats-server -c "$W/$NAME.conf"
