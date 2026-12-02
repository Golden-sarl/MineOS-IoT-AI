#!/bin/bash
# Run as root inside WSL:  bash tests/sql/local/run_local.sh [fresh]
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
DB=mineos_iot_test
[ "${1:-}" = "fresh" ] && su postgres -c "dropdb --if-exists $DB" && su postgres -c "createdb $DB"
for m in "$ROOT"/db/migrations/*/migration.sql; do
  echo "=== $m"
  su postgres -c "psql -d $DB -v ON_ERROR_STOP=1 -q -f '$m'" || { echo "FAILED: $m"; exit 1; }
done
su postgres -c "psql -d $DB -v ON_ERROR_STOP=1 -f '$ROOT/tests/sql/iot_schema_tests.sql'" 2>&1 | grep -E "PASS|FAIL|ERROR"
