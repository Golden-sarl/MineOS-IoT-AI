-- GAR-IT-001 Rev 01 (DRAFT) | Database tests for the iot schema.
-- First executed 2 Dec 2026 on PostgreSQL 16.15 + TimescaleDB 2.32.1 (WSL): all 4 migrations apply, 54 checks pass. Not yet run on staging.
-- Run on a disposable DB after the 4 migrations (see tests/sql/local/):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/iot_schema_tests.sql
-- Runs in one transaction and rolls back. Needs a superuser or a role that can SET ROLE to iot_* roles.
-- Migration 4 covered at the end. Covers T-DAT-01..07 and T-SEC-05, 08, 09, 10 from tests/test-plan.md.

BEGIN;

-- helpers live in a throwaway schema (rolled back) so SET ROLE'd roles can call them
CREATE SCHEMA tst;
GRANT USAGE ON SCHEMA tst TO PUBLIC;

CREATE FUNCTION tst.expect_fail(sql text, label text, expected_state text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE sql;
  EXCEPTION WHEN OTHERS THEN
    IF expected_state IS NOT NULL AND SQLSTATE <> expected_state THEN
      RAISE EXCEPTION 'FAIL  %: failed for the wrong reason (% %), expected %', label, SQLSTATE, SQLERRM, expected_state;
    END IF;
    RAISE NOTICE 'PASS  % (% %)', label, SQLSTATE, SQLERRM;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL  %: statement should have failed', label;
END $$;

CREATE FUNCTION tst.expect(cond boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS TRUE THEN RAISE NOTICE 'PASS  %', label;
  ELSE RAISE EXCEPTION 'FAIL  %', label; END IF;
END $$;

-- ---------------------------------------------------------------- fixtures
CREATE TABLE tst.fx AS SELECT
  '11111111-1111-1111-1111-111111111111'::uuid AS company,
  '22222222-2222-2222-2222-222222222222'::uuid AS site,
  '33333333-3333-3333-3333-333333333333'::uuid AS other_site,
  'aaaaaaaa-0000-0000-0000-00000000000a'::uuid AS maker,
  'bbbbbbbb-0000-0000-0000-00000000000b'::uuid AS checker,
  'dddddddd-0000-0000-0000-00000000000d'::uuid AS dev,
  'eeeeeeee-0000-0000-0000-00000000000e'::uuid AS tag,
  'ffffffff-0000-0000-0000-00000000000f'::uuid AS dev2,
  'ffffffff-0000-0000-0000-0000000000f2'::uuid AS tag2;
GRANT SELECT ON tst.fx TO PUBLIC;

INSERT INTO iot.field_registry (field_key, module, description, uom, agg_mode) VALUES
  ('test.diesel.litres',  'test', 'device-fed after cutover', 'L', 'sum'),
  ('test.acid.litres',    'test', 'parallel-run field',       'L', 'sum');
INSERT INTO iot.devices (id, company_id, site_id, code, type, location, protocol, status)
  SELECT dev,  company, site, 'T-DEV-1', 'diesel_tank_probe', 'tank 1', 'modbus_tcp', 'active' FROM tst.fx;
INSERT INTO iot.devices (id, company_id, site_id, code, type, location, protocol, status)
  SELECT dev2, company, site, 'T-DEV-2', 'dosing_flowmeter', 'dose 1', 'modbus_tcp', 'active' FROM tst.fx;
INSERT INTO iot.tags (id, device_id, code, measure, uom, maps_to_field, expected_interval_s)
  SELECT tag,  dev,  'T-TAG-1', 'level', 'L', 'test.diesel.litres', 60 FROM tst.fx;
INSERT INTO iot.tags (id, device_id, code, measure, uom, maps_to_field, expected_interval_s)
  SELECT tag2, dev2, 'T-TAG-2', 'flow',  'L', 'test.acid.litres',   60 FROM tst.fx;

-- ---------------------------------------------------------------- T-DAT-01/02 policies
SELECT tst.expect(
  (SELECT count(*) FROM timescaledb_information.jobs WHERE proc_name = 'policy_compression' AND hypertable_name = 'readings') = 1,
  'T-DAT-01 compression policy on readings');
SELECT tst.expect(
  (SELECT count(*) FROM timescaledb_information.jobs WHERE proc_name = 'policy_retention' AND hypertable_name = 'readings') = 1,
  'T-DAT-01 retention policy on readings');
SELECT tst.expect(
  (SELECT count(*) FROM timescaledb_information.jobs j
     JOIN timescaledb_information.continuous_aggregates c
       ON c.materialization_hypertable_name = j.hypertable_name AND c.materialization_hypertable_schema = j.hypertable_schema
    WHERE j.proc_name = 'policy_retention') = 0,
  'T-DAT-01 no retention on continuous aggregates (kept permanently)');

-- ---------------------------------------------------------------- T-DAT-03 idempotent readings
INSERT INTO iot.readings (tag_id, ts, value) SELECT tag, '2026-12-01T00:00:00Z', 10 FROM tst.fx
  ON CONFLICT DO NOTHING;
INSERT INTO iot.readings (tag_id, ts, value) SELECT tag, '2026-12-01T00:00:00Z', 99 FROM tst.fx
  ON CONFLICT DO NOTHING;
SELECT tst.expect((SELECT count(*) FROM iot.readings) = 1 AND (SELECT value FROM iot.readings) = 10,
  'T-DAT-03 duplicate (tag, ts) is a no-op');

-- ---------------------------------------------------------------- field entries: manual, immutability, reversal
INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by)
  SELECT company, site, 'test.diesel.litres', now(), 100, 'L', 'manual', 'k-manual-1', maker FROM tst.fx;
SELECT tst.expect((SELECT is_shadow FROM iot.field_entries WHERE idempotency_key = 'k-manual-1') = false, 'manual accepted while manual is in force');
SELECT tst.expect_fail($$UPDATE iot.field_entries SET value = 1$$, 'T-SEC-10 UPDATE refused', '23000');
SELECT tst.expect_fail($$DELETE FROM iot.field_entries$$, 'T-SEC-10 DELETE refused', '23000');
SELECT tst.expect_fail($$TRUNCATE iot.field_entries$$, 'T-SEC-10 TRUNCATE refused', '23000');
SELECT tst.expect_fail($$INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by)
  SELECT company, site, 'test.diesel.litres', now(), 100, 'L', 'manual', 'k-manual-1', maker FROM tst.fx$$, 'duplicate idempotency key refused', '23505');

INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by, reversal_of_id, reversal_reason)
  SELECT e.company_id, e.site_id, e.field_key, e.observed_at, -e.value, e.uom, e.source, 'k-rev-1', e.entered_by, e.id, 'wrong volume'
  FROM iot.field_entries e WHERE e.idempotency_key = 'k-manual-1';
SELECT tst.expect_fail($$INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by, reversal_of_id, reversal_reason)
  SELECT e.company_id, e.site_id, e.field_key, e.observed_at, -e.value, e.uom, e.source, 'k-rev-2', e.entered_by, e.id, 'again'
  FROM iot.field_entries e WHERE e.idempotency_key = 'k-manual-1'$$, 'an entry can be reversed only once', '23505');
SELECT tst.expect((SELECT count(*) FROM iot.v_field_live WHERE field_key = 'test.diesel.litres') = 0, 'reversed entry and its reversal drop out of v_field_live');

-- ---------------------------------------------------------------- T-DAT-05 cutover manual -> device
SELECT tst.expect_fail($$INSERT INTO iot.field_source (site_id, field_key, source, tag_id, effective_from, requested_by, approved_by)
  SELECT site, 'test.diesel.litres', 'device', tag, now() - interval '1 hour', maker, maker FROM tst.fx$$, 'T-SEC-09 maker cannot approve own source switch', '23514');
INSERT INTO iot.field_source (site_id, field_key, source, tag_id, effective_from, requested_by, approved_by, approved_at)
  SELECT site, 'test.diesel.litres', 'device', tag, now() - interval '1 hour', maker, checker, now() FROM tst.fx;
SELECT tst.expect((SELECT source FROM iot.fn_field_source((SELECT site FROM tst.fx), 'test.diesel.litres', now())) = 'device', 'device in force after approved switch');
SELECT tst.expect((SELECT source FROM iot.fn_field_source((SELECT site FROM tst.fx), 'test.diesel.litres', now() - interval '2 hours')) = 'manual', 'effective-dated: manual before the switch');
SELECT tst.expect_fail($$INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by)
  SELECT company, site, 'test.diesel.litres', now(), 50, 'L', 'manual', 'k-manual-2', maker FROM tst.fx$$, 'manual refused on device-fed field (no silent alarm)');
INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, tag_id, idempotency_key)
  SELECT company, site, 'test.diesel.litres', now(), 60, 'L', 'device', tag, 'k-dev-1' FROM tst.fx;
INSERT INTO iot.alarms (company_id, site_id, tag_id, type, rule_key, severity, dedupe_key)
  SELECT company, site, tag, 'silent_device', 'device.silent', 'red', 'silent:T-TAG-1' FROM tst.fx;
INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by)
  SELECT company, site, 'test.diesel.litres', now(), 55, 'L', 'manual', 'k-manual-3', maker FROM tst.fx;
SELECT tst.expect((SELECT count(*) FROM iot.v_field_effective WHERE field_key = 'test.diesel.litres') = 2, 'fallback manual allowed while silent_device alarm is open; both rows effective');

-- ---------------------------------------------------------------- T-DAT-06 parallel run, shadow rows, gap report
SELECT tst.expect_fail($$INSERT INTO iot.parallel_runs (site_id, field_key, tag_id, started_at, planned_end, opened_by)
  SELECT site, 'test.acid.litres', tag2, now(), now() + interval '10 days', maker FROM tst.fx$$, 'T-DAT-06 run shorter than 28 days refused', '23514');
SELECT tst.expect_fail($$INSERT INTO iot.parallel_runs (site_id, field_key, tag_id, started_at, planned_end, opened_by)
  SELECT site, 'test.acid.litres', tag2, now(), now() + interval '90 days', maker FROM tst.fx$$, 'T-DAT-06 run longer than 56 days refused', '23514');
INSERT INTO iot.parallel_runs (id, site_id, field_key, tag_id, started_at, planned_end, opened_by)
  SELECT '99999999-0000-0000-0000-000000000009', site, 'test.acid.litres', tag2, now() - interval '1 day', now() - interval '1 day' + interval '35 days', maker FROM tst.fx;
INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key, entered_by)
  SELECT company, site, 'test.acid.litres', now(), 100, 'L', 'manual', 'k-par-m', maker FROM tst.fx;
INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, tag_id, idempotency_key)
  SELECT company, site, 'test.acid.litres', now(), 101, 'L', 'device', tag2, 'k-par-d' FROM tst.fx;
SELECT tst.expect((SELECT is_shadow FROM iot.field_entries WHERE idempotency_key = 'k-par-d') = true, 'device value is shadow during parallel run');
SELECT tst.expect((SELECT count(*) FROM iot.v_field_effective WHERE field_key = 'test.acid.litres') = 1, 'only manual is book of record during parallel run');

-- tolerance setting (approved fixture row, global 2%)
INSERT INTO iot.thresholds (company_id, rule_key, level, scope_type, comparator, value, effective_from, status, maker_id, checker_id, decided_at)
  SELECT company, 'gap.tolerance_pct', 'red', 'global', 'abs_pct_gt', 2, now() - interval '1 year', 'approved', maker, checker, now() FROM tst.fx;
SELECT tst.expect(
  (SELECT gap_pct = 1.000 AND within_tolerance FROM iot.fn_gap_report('99999999-0000-0000-0000-000000000009') LIMIT 1),
  'T-DAT-06 gap report: 101 vs 100 = 1.000 % and within 2 % tolerance');

-- ---------------------------------------------------------------- T-DAT-07 thresholds
SELECT tst.expect_fail($$INSERT INTO iot.thresholds (company_id, rule_key, level, scope_type, comparator, value, effective_from, status, maker_id, checker_id, decided_at)
  SELECT company, 'x.rule', 'red', 'global', 'lt', 1, now(), 'approved', maker, maker, now() FROM tst.fx$$, 'T-SEC-09 maker = checker refused', '23514');
INSERT INTO iot.thresholds (id, company_id, rule_key, level, scope_type, scope_ref, comparator, value, effective_from, status, maker_id)
  SELECT '88888888-0000-0000-0000-000000000008', company, 'tag.level.low', 'red', 'tag', tag::text, 'lt', 10, now() - interval '1 day', 'pending', maker FROM tst.fx;
SELECT tst.expect_fail($$UPDATE iot.thresholds SET value = 11 WHERE id = '88888888-0000-0000-0000-000000000008'$$, 'pending threshold is frozen', '23000');
SELECT tst.expect_fail($$UPDATE iot.thresholds SET status = 'approved', checker_id = (SELECT maker FROM tst.fx), decided_at = now() WHERE id = '88888888-0000-0000-0000-000000000008'$$, 'maker cannot approve own threshold');
UPDATE iot.thresholds SET status = 'approved', checker_id = (SELECT checker FROM tst.fx), decided_at = now() WHERE id = '88888888-0000-0000-0000-000000000008';
SELECT tst.expect_fail($$UPDATE iot.thresholds SET value = 12 WHERE id = '88888888-0000-0000-0000-000000000008'$$, 'decided threshold is immutable', '23000');
SELECT tst.expect_fail($$DELETE FROM iot.thresholds$$, 'thresholds cannot be deleted', '23000');
INSERT INTO iot.thresholds (company_id, rule_key, level, scope_type, comparator, value, effective_from, status, maker_id, checker_id, decided_at)
  SELECT company, 'tag.level.low', 'red', 'global', 'lt', 25, now() - interval '1 day', 'approved', maker, checker, now() FROM tst.fx;
SELECT tst.expect((SELECT value FROM iot.fn_threshold('tag.level.low', 'red', (SELECT site FROM tst.fx), jsonb_build_object('tag', (SELECT tag FROM tst.fx)::text), now())) = 10,
  'T-DAT-07 tag-scoped limit beats global');
SELECT tst.expect((SELECT value FROM iot.fn_threshold('tag.level.low', 'red', (SELECT site FROM tst.fx), '{}'::jsonb, now())) = 25,
  'T-DAT-07 global limit used when no tag scope');
SELECT tst.expect((SELECT count(*) FROM iot.fn_threshold('tag.level.low', 'red', (SELECT site FROM tst.fx), '{}'::jsonb, now() - interval '3 days')) = 0,
  'T-DAT-07 nothing in force before effective_from');

-- ---------------------------------------------------------------- T-SEC-05 fail-closed RLS
SET LOCAL ROLE iot_api;
SELECT tst.expect((SELECT count(*) FROM iot.devices) = 0, 'T-SEC-05 no app.site_ids => zero devices');
SELECT tst.expect((SELECT count(*) FROM iot.v_readings) = 0, 'T-SEC-05 no app.site_ids => zero readings via view');
SELECT set_config('app.site_ids', (SELECT other_site::text FROM tst.fx), true);
SELECT tst.expect((SELECT count(*) FROM iot.devices) = 0, 'T-SEC-06 other site rights => zero devices of this site');
SELECT set_config('app.site_ids', (SELECT site::text FROM tst.fx), true);
SELECT tst.expect((SELECT count(*) FROM iot.devices) = 2, 'allowed site => its devices');
SELECT tst.expect((SELECT count(*) FROM iot.v_readings) = 1, 'allowed site => its readings via view');
SELECT tst.expect_fail($$SELECT count(*) FROM iot.readings$$, 'direct SELECT on iot.readings denied for iot_api', '42501');
RESET ROLE;

-- ---------------------------------------------------------------- T-SEC-08 AI role limits
INSERT INTO iot.ai_outputs (id, company_id, site_id, kind, model, model_version, inputs, inputs_hash, output, confidence)
  SELECT '77777777-0000-0000-0000-000000000007', company, site, 'anomaly', 'sc-baseline-mad', '1.0', '{}'::jsonb, 'h', '{}'::jsonb, 0.8 FROM tst.fx;
SET LOCAL ROLE iot_ai;
SELECT set_config('app.site_ids', (SELECT site::text FROM tst.fx), true);
SELECT tst.expect_fail($$UPDATE iot.alarms SET cleared_at = now()$$, 'AI cannot UPDATE alarms', '42501');
SELECT tst.expect_fail($$DELETE FROM iot.alarms$$, 'AI cannot DELETE alarms', '42501');
SELECT tst.expect_fail($$INSERT INTO iot.field_entries (company_id, site_id, field_key, observed_at, value, uom, source, idempotency_key)
  SELECT company, site, 'test.acid.litres', now(), 1, 'L', 'calculated', 'k-ai' FROM tst.fx$$, 'AI cannot write field entries', '42501');
SELECT tst.expect_fail($$INSERT INTO iot.thresholds (company_id, rule_key, level, scope_type, comparator, value, effective_from, maker_id)
  SELECT company, 'z', 'red', 'global', 'lt', 1, now(), maker FROM tst.fx$$, 'AI cannot write thresholds', '42501');
SELECT tst.expect_fail($$INSERT INTO iot.alarms (company_id, site_id, tag_id, type, rule_key, severity, raised_by, dedupe_key)
  SELECT company, site, tag, 'threshold', 'r', 'red', 'rule', 'ai-as-rule' FROM tst.fx$$, 'AI cannot raise alarms as raised_by = rule', '42501');
SELECT tst.expect_fail($$INSERT INTO iot.alarms (company_id, site_id, tag_id, type, rule_key, severity, raised_by, dedupe_key)
  SELECT company, site, tag, 'anomaly', 'r', 'red', 'ai', 'ai-no-output' FROM tst.fx$$, 'AI alarm without ai_output_id refused', '23514');
INSERT INTO iot.alarms (company_id, site_id, tag_id, type, rule_key, severity, raised_by, ai_output_id, dedupe_key)
  SELECT company, site, tag, 'anomaly', 'anomaly.flow_vs_level', 'red', 'ai', '77777777-0000-0000-0000-000000000007', 'ai-ok' FROM tst.fx;
RESET ROLE;
SELECT tst.expect((SELECT count(*) FROM iot.alarms WHERE raised_by = 'ai') = 1, 'AI can INSERT an alarm with an output id');

-- ---------------------------------------------------------------- ai_outputs audit trail
SELECT tst.expect_fail($$UPDATE iot.ai_outputs SET output = '{"x":1}'::jsonb$$, 'ai_outputs content immutable', '23000');
SELECT tst.expect_fail($$DELETE FROM iot.ai_outputs$$, 'ai_outputs cannot be deleted', '23000');
UPDATE iot.ai_outputs SET reviewed_by = (SELECT checker FROM tst.fx), reviewed_at = now(), review_decision = 'accepted';
SELECT tst.expect_fail($$UPDATE iot.ai_outputs SET review_decision = 'rejected'$$, 'review can be set only once', '23000');

-- ---------------------------------------------------------------- migration 4 (spine alignment)
SELECT tst.expect(substring(iot.uuid_v7()::text FROM 15 FOR 1) = '7', 'UUIDv7 version nibble is 7');
SELECT tst.expect((SELECT rowversion FROM iot.alarms WHERE dedupe_key = 'ai-ok') = 1, 'rowversion starts at 1');
UPDATE iot.alarms SET ack_at = now() WHERE dedupe_key = 'ai-ok';
SELECT tst.expect((SELECT rowversion FROM iot.alarms WHERE dedupe_key = 'ai-ok') = 2, 'rowversion increments on update');
SELECT tst.expect_fail($$DELETE FROM iot.alarms$$, 'alarms are never deleted (8-year retention)', '23000');
SELECT tst.expect_fail($$UPDATE iot.parallel_runs SET status = 'closed', decision = 'cutover', ended_at = now(), closed_by = (SELECT checker FROM tst.fx)
  WHERE id = '99999999-0000-0000-0000-000000000009'$$, 'cutover refused without 28 days within tolerance', '23514');
SELECT tst.expect_fail($$INSERT INTO iot.overrides (company_id, site_id, subject_table, subject_id, requested_by, supervisor_id, reason, photo_ref, idempotency_key)
  SELECT company, site, 'iot.field_entries', gen_random_uuid(), maker, maker, 'weighbridge stuck', 'photo-1', 'ov-1' FROM tst.fx$$, 'override: supervisor must differ from requester', '23514');
SELECT tst.expect_fail($$INSERT INTO iot.overrides (company_id, site_id, subject_table, subject_id, requested_by, supervisor_id, reason, photo_ref, idempotency_key)
  SELECT company, site, 'iot.field_entries', gen_random_uuid(), maker, checker, 'weighbridge stuck', '', 'ov-2' FROM tst.fx$$, 'override: photo is mandatory', '23514');
INSERT INTO iot.overrides (company_id, site_id, subject_table, subject_id, requested_by, supervisor_id, reason, photo_ref, idempotency_key)
  SELECT company, site, 'iot.field_entries', gen_random_uuid(), maker, checker, 'weighbridge stuck, manual weight', 'photo-1', 'ov-3' FROM tst.fx;
SELECT tst.expect_fail($$UPDATE iot.overrides SET reason = 'changed afterwards'$$, 'overrides are append-only', '23000');
SELECT tst.expect((SELECT count(*) FROM iot.device_type WHERE code IN ('cctv_camera','drone_survey','weather_station')) = 3, 'master-prompt device types present');

ROLLBACK;
