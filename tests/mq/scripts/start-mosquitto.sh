#!/bin/bash
# Usage: start-mosquitto.sh <conf-dir> <pki-dir>   (runs in the foreground; stop with pkill -f mineos-mq/mosq)
set -euo pipefail
CONF="$1"; PKI="$2"
W=/tmp/mineos-mq/mosq
rm -rf "$W"; mkdir -p "$W"
cp "$CONF/mosquitto.conf" "$CONF/acl.conf" "$W/"
cp "$PKI/ca.crt" "$PKI/server.crt" "$PKI/server.key" "$W/"
chmod 600 "$W/server.key" "$W/acl.conf"
sed -i "s#__DIR__#$W#g" "$W/mosquitto.conf"
exec mosquitto -c "$W/mosquitto.conf"
