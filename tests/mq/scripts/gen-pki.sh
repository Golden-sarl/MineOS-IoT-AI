#!/bin/bash
# Test PKI for the MQTT mTLS tests: one good CA, one rogue CA, server cert, and client certs whose CN is the device/service name.
# Usage: gen-pki.sh <output-dir>      Validity 2 days. Throw-away material, never used outside tests.
set -euo pipefail
OUT="$1"
rm -rf "$OUT"; mkdir -p "$OUT"; cd "$OUT"

mkca() { openssl req -x509 -newkey rsa:2048 -nodes -keyout "$1.key" -out "$1.crt" -subj "/CN=$2" -days 2 2>/dev/null; }
issue() { # name ca cn san
  openssl req -newkey rsa:2048 -nodes -keyout "$1.key" -out "$1.csr" -subj "/CN=$3" 2>/dev/null
  { echo "basicConstraints=CA:FALSE"; [ -n "${4:-}" ] && echo "subjectAltName=$4"; true; } > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA "$2.crt" -CAkey "$2.key" -CAcreateserial -out "$1.crt" -days 2 -extfile "$1.ext" 2>/dev/null
}

mkca ca "MineOS Test CA"
mkca rogue-ca "Rogue CA"
issue server ca localhost "DNS:localhost,IP:127.0.0.1"
for c in gw-site-a-1 dev-wb1 dev-wb2 edge-ingest edge-alarm-engine; do issue "$c" ca "$c"; done
issue rogue rogue-ca dev-wb1          # right name, wrong CA
chmod 644 ./*.crt ./*.key
ls "$OUT" | tr '\n' ' '; echo
