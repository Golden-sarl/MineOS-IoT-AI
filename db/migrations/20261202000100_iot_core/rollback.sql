-- DEV/STAGING ONLY. Never run in production (forward-only; see runbook section 9).
DROP MATERIALIZED VIEW IF EXISTS iot.readings_1d;
DROP MATERIALIZED VIEW IF EXISTS iot.readings_1h;
DROP TABLE IF EXISTS iot.alarms;
DROP TABLE IF EXISTS iot.readings;
DROP TABLE IF EXISTS iot.tags;
DROP TABLE IF EXISTS iot.devices;
DROP TABLE IF EXISTS iot.field_registry;
DROP TABLE IF EXISTS iot.device_type;
DROP TABLE IF EXISTS iot.protocol;
