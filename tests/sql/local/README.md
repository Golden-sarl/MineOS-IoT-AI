# Run the SQL locally (Ubuntu 24.04 in WSL, no Docker)

Used for the first execution on 2 December 2026: PostgreSQL 16.15 + TimescaleDB 2.32.1.

1. Install (as root in WSL): `apt-get install postgresql postgresql-contrib`, add the Timescale apt repository
   (`https://packagecloud.io/timescale/timescaledb/ubuntu/ noble main`), then install the TimescaleDB build that matches the
   Ubuntu Postgres patch level. **Gotcha:** the newest Timescale package needs PostgreSQL >= 16.16, while Ubuntu noble ships 16.15,
   so pin `timescaledb-2-postgresql-16=2.32.1~ubuntu24.04-1615` and `timescaledb-2-loader-postgresql-16=<same>`.
2. Add `shared_preload_libraries = 'timescaledb'` to `/etc/postgresql/16/main/postgresql.conf` and restart the cluster.
3. `./run_local.sh fresh` creates database `mineos_iot_test`, applies the 4 migrations, runs `../iot_schema_tests.sql`.

Test data lives in a throwaway schema inside a transaction that is rolled back; the migrated schema stays for inspection.
