-- GAR-IT-001 Rev 01 (DRAFT) | migration 4 of 4: alignment with the MineOS spine (master prompt)
-- Adds: UUIDv7 ids, standard columns, rowversion, overrides, cutover gate, extra device types, alarm retention guard.
-- Applied and tested on PostgreSQL 16.15 + TimescaleDB 2.32.1 (local WSL); not yet on staging. Additive only: no column of migrations 1-3 is dropped or retyped.

-- ---------------------------------------------------------------------------
-- UUIDv7 (PostgreSQL 18 has a native uuidv7(); this is the portable fallback)
-- ---------------------------------------------------------------------------
CREATE FUNCTION iot.uuid_v7() RETURNS uuid LANGUAGE sql VOLATILE AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              placing substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
              FROM 1 FOR 6),
      52, 1), 53, 1),
    'hex')::uuid
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['devices','tags','alarms','field_entries','field_source','parallel_runs',
                           'thresholds','ai_outputs','ai_draft_workrequests'] LOOP
    EXECUTE format('ALTER TABLE iot.%I ALTER COLUMN id SET DEFAULT iot.uuid_v7()', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Standard columns on every iot business table (Technology Standard, as quoted in the master prompt).
-- iot.readings is excluded on purpose: it is a hypertable with the column set fixed by the spec
-- (tag_id, ts, value, quality) and carries ingested_at. Outbox tables keep their own shape.
-- Append-only tables (field_entries, overrides) never set updated_*; their change history is the reversal chain.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['devices','tags','alarms','field_entries','field_source','parallel_runs',
                           'thresholds','ai_outputs','ai_draft_workrequests','alert_queue'] LOOP
    EXECUTE format($f$
      ALTER TABLE iot.%1$I
        ADD COLUMN IF NOT EXISTS company_id       uuid,
        ADD COLUMN IF NOT EXISTS site_id          uuid,
        ADD COLUMN IF NOT EXISTS docno            text,
        ADD COLUMN IF NOT EXISTS business_date    date,
        ADD COLUMN IF NOT EXISTS source           text NOT NULL DEFAULT 'manual',
        ADD COLUMN IF NOT EXISTS geo              jsonb,
        ADD COLUMN IF NOT EXISTS created_at       timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN IF NOT EXISTS created_by       uuid,
        ADD COLUMN IF NOT EXISTS updated_at       timestamptz,
        ADD COLUMN IF NOT EXISTS updated_by       uuid,
        ADD COLUMN IF NOT EXISTS approved_at      timestamptz,
        ADD COLUMN IF NOT EXISTS approved_by      uuid,
        ADD COLUMN IF NOT EXISTS reversal_of_id   uuid,
        ADD COLUMN IF NOT EXISTS rowversion       bigint NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS idempotency_key  text,
        ADD COLUMN IF NOT EXISTS entry_device_id  uuid   -- registered device the change came from (rights chain: registered device)
    $f$, t);
  END LOOP;
END $$;
-- 'status' already exists with table-specific meaning on devices, field_source(no), parallel_runs, thresholds,
-- ai_draft_workrequests, alert_queue; add it where missing.
ALTER TABLE iot.tags         ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE iot.alarms       ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'open';
ALTER TABLE iot.field_entries ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'posted';
ALTER TABLE iot.field_source ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE iot.ai_outputs   ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'stored';

-- Where a column was added NULLable but a business column already carries the same fact, keep them in sync by default.
UPDATE iot.alarms SET business_date = (raised_at AT TIME ZONE 'UTC')::date WHERE business_date IS NULL;

CREATE INDEX IF NOT EXISTS alarms_business_date_idx ON iot.alarms (site_id, business_date);

-- rowversion + updated_at on tables that are allowed to change (not append-only ones)
CREATE FUNCTION iot.trg_rowversion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.rowversion := COALESCE(OLD.rowversion, 0) + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['devices','tags','alarms','field_source','parallel_runs','thresholds',
                           'ai_outputs','ai_draft_workrequests','alert_queue'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON iot.%I FOR EACH ROW EXECUTE FUNCTION iot.trg_rowversion()', 'zz_rowversion_' || t, t);
  END LOOP;
END $$;
-- trigger name prefix 'zz_' makes it fire after the guard triggers (alphabetical order).

-- Generic append-only guard
CREATE FUNCTION iot.trg_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (op=%)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END $$;

-- Alarms and audit are kept 8 years: no deletion path. Archival, if ever needed, is a reviewed migration.
CREATE TRIGGER alarms_no_delete BEFORE DELETE OR TRUNCATE ON iot.alarms
  FOR EACH STATEMENT EXECUTE FUNCTION iot.trg_append_only();
-- (the row-level DELETE guard on ai_outputs already exists from migration 3)

-- ---------------------------------------------------------------------------
-- Overrides: need a named supervisor, a reason and a photo; management is alerted via the alert queue.
-- ---------------------------------------------------------------------------
CREATE TABLE iot.overrides (
  id               uuid PRIMARY KEY DEFAULT iot.uuid_v7(),
  company_id       uuid NOT NULL,
  site_id          uuid NOT NULL,
  subject_table    text NOT NULL,
  subject_id       uuid NOT NULL,
  requested_by     uuid NOT NULL,
  supervisor_id    uuid NOT NULL,                     -- named supervisor (HR record required: checked in the API)
  reason           text NOT NULL CHECK (length(btrim(reason)) >= 5),
  photo_ref        text NOT NULL CHECK (length(btrim(photo_ref)) > 0),
  entry_device_id  uuid,
  geo              jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  idempotency_key  text NOT NULL,
  CHECK (supervisor_id <> requested_by),              -- segregation of duties
  UNIQUE (site_id, idempotency_key)
);
CREATE TRIGGER overrides_append_only BEFORE UPDATE OR DELETE ON iot.overrides
  FOR EACH ROW EXECUTE FUNCTION iot.trg_append_only();
CREATE TRIGGER overrides_no_truncate BEFORE TRUNCATE ON iot.overrides
  FOR EACH STATEMENT EXECUTE FUNCTION iot.trg_append_only();

ALTER TABLE iot.overrides ENABLE ROW LEVEL SECURITY;
CREATE POLICY overrides_site_sel ON iot.overrides FOR SELECT TO iot_api, iot_report_ro USING (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY overrides_api_ins  ON iot.overrides FOR INSERT TO iot_api WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
GRANT SELECT, INSERT ON iot.overrides TO iot_api;
GRANT SELECT ON iot.overrides TO iot_report_ro;

-- ---------------------------------------------------------------------------
-- Cutover gate: a field may move manual -> device only after 4 weeks within tolerance (gap report).
-- ---------------------------------------------------------------------------
CREATE FUNCTION iot.fn_cutover_ready(p_run uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT count(*) = 28 AND bool_and(COALESCE(g.within_tolerance, false))
  FROM iot.fn_gap_report(p_run) g
  WHERE g.day >= current_date - 28 AND g.day < current_date
$$;

CREATE FUNCTION iot.trg_parallel_cutover_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'closed' AND NEW.decision = 'cutover' AND OLD.status = 'open'
     AND NOT iot.fn_cutover_ready(NEW.id) THEN
    RAISE EXCEPTION 'cutover refused: the last 28 days are not all within tolerance (see iot.fn_gap_report)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER parallel_runs_cutover_gate BEFORE UPDATE ON iot.parallel_runs
  FOR EACH ROW EXECUTE FUNCTION iot.trg_parallel_cutover_gate();

-- ---------------------------------------------------------------------------
-- More device types from the master prompt (CCTV P1; drones and weather P3) and import feeds
-- ---------------------------------------------------------------------------
INSERT INTO iot.device_type (code, category, priority, description) VALUES
  ('cctv_camera',     'sensor',      1, 'CCTV camera (weighbridge / gate evidence)'),
  ('drone_survey',    'sensor',      3, 'Drone survey feed'),
  ('weather_station', 'sensor',      3, 'Weather station / rain gauge'),
  ('price_feed',      'integration', 2, 'LME price feed (import)'),
  ('bank_feed',       'integration', 2, 'Bank statements / payment files (import)')
ON CONFLICT (code) DO NOTHING;
INSERT INTO iot.protocol (code, description) VALUES
  ('file_import', 'Scheduled file/API import through the gateway (price feed, bank statements)')
ON CONFLICT (code) DO NOTHING;
