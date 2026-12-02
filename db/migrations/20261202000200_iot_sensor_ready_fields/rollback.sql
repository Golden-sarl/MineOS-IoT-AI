-- DEV/STAGING ONLY.

DROP VIEW IF EXISTS iot.v_field_effective;
DROP VIEW IF EXISTS iot.v_field_live;
DROP TABLE IF EXISTS iot.field_entries;
DROP FUNCTION IF EXISTS iot.trg_field_entries_source();
DROP FUNCTION IF EXISTS iot.trg_field_entries_immutable();
DROP TABLE IF EXISTS iot.parallel_runs;
DROP FUNCTION IF EXISTS iot.fn_field_source(uuid, text, timestamptz);
DROP TABLE IF EXISTS iot.field_source;
DROP TABLE IF EXISTS iot.sync_state;
DROP TABLE IF EXISTS iot.outbox;
DROP TABLE IF EXISTS iot.idempotency_keys;
