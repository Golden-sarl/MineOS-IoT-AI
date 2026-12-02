-- DEV/STAGING ONLY.
DROP FUNCTION IF EXISTS iot.fn_gap_report(uuid);
DROP VIEW IF EXISTS iot.v_field_effective_secure, iot.v_field_live_secure, iot.v_readings_1d, iot.v_readings_1h, iot.v_readings;
DROP TABLE IF EXISTS iot.alert_queue, iot.ai_draft_workrequests;
ALTER TABLE iot.alarms DROP CONSTRAINT IF EXISTS alarms_ai_needs_output, DROP CONSTRAINT IF EXISTS alarms_ai_output_fk;
DROP TABLE IF EXISTS iot.ai_outputs;
DROP FUNCTION IF EXISTS iot.trg_ai_outputs_guard();
DROP FUNCTION IF EXISTS iot.fn_threshold(text,text,uuid,jsonb,timestamptz);
DROP TABLE IF EXISTS iot.thresholds;
DROP FUNCTION IF EXISTS iot.trg_thresholds_guard();
DROP FUNCTION IF EXISTS iot.fn_allowed_sites();
-- roles are left in place (cluster-level objects)
