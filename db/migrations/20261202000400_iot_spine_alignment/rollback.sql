-- DEV/STAGING ONLY.
DROP TRIGGER IF EXISTS parallel_runs_cutover_gate ON iot.parallel_runs;
DROP FUNCTION IF EXISTS iot.trg_parallel_cutover_gate();
DROP FUNCTION IF EXISTS iot.fn_cutover_ready(uuid);
DROP TABLE IF EXISTS iot.overrides;
DROP TRIGGER IF EXISTS alarms_no_delete ON iot.alarms;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['devices','tags','alarms','field_source','parallel_runs','thresholds','ai_outputs','ai_draft_workrequests','alert_queue'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON iot.%I', 'zz_rowversion_' || t, t);
  END LOOP; END $$;
DROP FUNCTION IF EXISTS iot.trg_append_only();
DROP FUNCTION IF EXISTS iot.trg_rowversion();
-- added columns are left in place (additive); drop them by hand only in a throwaway database.
DELETE FROM iot.device_type WHERE code IN ('cctv_camera','drone_survey','weather_station','price_feed','bank_feed');
DELETE FROM iot.protocol WHERE code = 'file_import';
