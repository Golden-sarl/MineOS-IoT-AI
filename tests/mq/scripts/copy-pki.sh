#!/bin/bash
# copy-pki.sh <from> <to>: copies the generated test PKI to a folder the Windows test runner can read
set -euo pipefail
mkdir -p "$2"
cp -r "$1"/. "$2"/
