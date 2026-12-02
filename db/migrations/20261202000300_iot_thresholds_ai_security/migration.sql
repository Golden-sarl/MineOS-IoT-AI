-- GAR-IT-001 Rev 01 (DRAFT) | migration 3 of 3: thresholds, AI audit/queues, roles, row-level security

-- ---------------------------------------------------------------------------
-- Effective-dated thresholds with maker-checker (Assumption A4: lives in iot until the
-- Control Centre settings store is confirmed; then replace with an adapter view).
-- Limits are NEVER hard-coded in services: they call iot.fn_threshold().
-- ---------------------------------------------------------------------------
CREATE TABLE iot.thresholds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL,
  site_id        uuid,                                  -- NULL = company default
  rule_key       text NOT NULL,                         -- matches alarms/alarm-rules.yaml
  level          text NOT NULL DEFAULT 'red' CHECK (level IN ('amber','red')),
  scope_type     text NOT NULL CHECK (scope_type IN ('global','device_type','tag','field','item')),
  scope_ref      text,                                  -- NULL only when scope_type = 'global'
  comparator     text NOT NULL CHECK (comparator IN ('gt','gte','lt','lte','outside','abs_pct_gt','minutes_gt','multiple_gt')),
  value          numeric NOT NULL,
  value2         numeric,                               -- upper bound for 'outside'
  uom            text,
  effective_from timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','approved','rejected')),
  maker_id       uuid NOT NULL,
  checker_id     uuid,
  decided_at     timestamptz,
  decision_note  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope_type = 'global') = (scope_ref IS NULL)),
  CHECK (comparator <> 'outside' OR value2 IS NOT NULL),
  CHECK (checker_id IS NULL OR checker_id <> maker_id),                       -- maker <> checker
  CHECK (status NOT IN ('approved','rejected') OR (checker_id IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX thresholds_lookup_idx ON iot.thresholds (rule_key, level, effective_from DESC) WHERE status = 'approved';

-- Rows are never deleted. Once submitted (pending) the limit itself is frozen; only the decision fields may change.
CREATE FUNCTION iot.trg_thresholds_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'thresholds cannot be deleted; create a new effective-dated version' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status IN ('approved','rejected') THEN
    RAISE EXCEPTION 'decided thresholds are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'pending' AND (NEW.rule_key, NEW.level, NEW.scope_type, NEW.scope_ref, NEW.comparator, NEW.value, NEW.value2,
                                 NEW.uom, NEW.effective_from, NEW.site_id, NEW.company_id, NEW.maker_id)
                      IS DISTINCT FROM (OLD.rule_key, OLD.level, OLD.scope_type, OLD.scope_ref, OLD.comparator, OLD.value, OLD.value2,
                                 OLD.uom, OLD.effective_from, OLD.site_id, OLD.company_id, OLD.maker_id) THEN
    RAISE EXCEPTION 'a pending threshold is frozen; reject it and submit a new version' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER thresholds_guard BEFORE UPDATE OR DELETE ON iot.thresholds
  FOR EACH ROW EXECUTE FUNCTION iot.trg_thresholds_guard();

-- Resolve the limit in force at p_at. Most specific scope wins, then site over company, then latest effective_from.
-- p_scopes example: {"tag":"<uuid>","device_type":"diesel_tank_probe","field":"ims.diesel.issue_litres","item":"DSL-001"}
CREATE FUNCTION iot.fn_threshold(p_rule text, p_level text, p_site uuid, p_scopes jsonb, p_at timestamptz)
RETURNS TABLE (id uuid, comparator text, value numeric, value2 numeric)
LANGUAGE sql STABLE AS $$
  SELECT t.id, t.comparator, t.value, t.value2
  FROM iot.thresholds t
  WHERE t.rule_key = p_rule AND t.level = p_level AND t.status = 'approved'
    AND t.effective_from <= p_at
    AND (t.site_id IS NULL OR t.site_id = p_site)
    AND (t.scope_type = 'global' OR t.scope_ref = p_scopes ->> t.scope_type)
  ORDER BY CASE t.scope_type WHEN 'global' THEN 3 WHEN 'device_type' THEN 2 ELSE 1 END,
           (t.site_id IS NULL),
           t.effective_from DESC
  LIMIT 1
$$;

-- ---------------------------------------------------------------------------
-- AI audit trail and the only three places the AI may write (plus iot.alarms)
-- ---------------------------------------------------------------------------
CREATE TABLE iot.ai_outputs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL,
  site_id        uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('days_of_cover','anomaly','predictive_maintenance','daily_report','assistant_answer')),
  model          text NOT NULL,                         -- algorithm or LLM id
  model_version  text NOT NULL,
  inputs         jsonb NOT NULL,                        -- exact inputs, or references + hash for large series
  inputs_hash    text NOT NULL,
  output         jsonb NOT NULL,
  confidence     numeric CHECK (confidence BETWEEN 0 AND 1),
  requested_by   uuid,                                  -- end user for assistant_answer
  created_at     timestamptz NOT NULL DEFAULT now(),
  reviewed_by    uuid,
  reviewed_at    timestamptz,
  review_decision text CHECK (review_decision IN ('accepted','rejected','needs_info')),
  review_note    text,
  CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  CHECK ((reviewed_by IS NULL) = (review_decision IS NULL))
);
CREATE INDEX ai_outputs_site_idx ON iot.ai_outputs (site_id, kind, created_at DESC);

ALTER TABLE iot.alarms ADD CONSTRAINT alarms_ai_output_fk FOREIGN KEY (ai_output_id) REFERENCES iot.ai_outputs(id);
ALTER TABLE iot.alarms ADD CONSTRAINT alarms_ai_needs_output CHECK (raised_by <> 'ai' OR ai_output_id IS NOT NULL);

-- Only the review columns may change, and only once.
CREATE FUNCTION iot.trg_ai_outputs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ai_outputs is an audit trail; rows cannot be deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.id, NEW.company_id, NEW.site_id, NEW.kind, NEW.model, NEW.model_version, NEW.inputs, NEW.inputs_hash, NEW.output, NEW.confidence, NEW.requested_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.company_id, OLD.site_id, OLD.kind, OLD.model, OLD.model_version, OLD.inputs, OLD.inputs_hash, OLD.output, OLD.confidence, OLD.requested_by, OLD.created_at) THEN
    RAISE EXCEPTION 'ai_outputs content is immutable; only review fields may be set' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.reviewed_by IS NOT NULL THEN
    RAISE EXCEPTION 'ai_outputs already reviewed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_outputs_guard BEFORE UPDATE OR DELETE ON iot.ai_outputs
  FOR EACH ROW EXECUTE FUNCTION iot.trg_ai_outputs_guard();

-- Draft work requests: MineOS maintenance consumes these and creates maint.workrequest in status 'draft' (Assumption A6).
CREATE TABLE iot.ai_draft_workrequests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL,
  site_id        uuid NOT NULL,
  asset_code     text NOT NULL,                         -- master code of the equipment
  device_id      uuid REFERENCES iot.devices(id),
  reason         text NOT NULL,
  evidence       jsonb NOT NULL,
  proposed_priority text NOT NULL CHECK (proposed_priority IN ('low','medium','high')),
  ai_output_id   uuid NOT NULL REFERENCES iot.ai_outputs(id),
  dedupe_key     text NOT NULL,                         -- one open draft per (asset, rule)
  status         text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','converted','dismissed')),
  converted_ref  text,                                  -- id of the maint.workrequest once created
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ai_draft_wr_open_idx ON iot.ai_draft_workrequests (dedupe_key) WHERE status = 'queued';

-- Alert queue: producers enqueue, a dispatcher (not the AI) calls ctl.alertroutes (Assumption A9).
CREATE TABLE iot.alert_queue (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   uuid NOT NULL,
  site_id      uuid NOT NULL,
  alarm_id     uuid REFERENCES iot.alarms(id),
  route_key    text NOT NULL,                           -- resolved by ctl.alertroutes to app/SMS/WhatsApp/email recipients
  severity     text NOT NULL CHECK (severity IN ('info','amber','red')),
  message      text NOT NULL,
  escalate_after interval,                              -- from setting, e.g. supervisor -> area head
  dedupe_key   text NOT NULL UNIQUE,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','dispatched','failed','suppressed')),
  attempts     integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE INDEX alert_queue_pending_idx ON iot.alert_queue (id) WHERE status = 'queued';

-- ---------------------------------------------------------------------------
-- Roles (NOLOGIN groups; login roles + secrets come from the vault, never from migrations)
-- ---------------------------------------------------------------------------
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['iot_ingest','iot_api','iot_ai','iot_report_ro'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
  END LOOP;
END $$;

-- Rights (fail-closed): the API resolves the profile/module/action/site/area/shift/device chain, then sets
-- app.site_ids for the transaction. No setting => empty array => zero rows.
CREATE FUNCTION iot.fn_allowed_sites() RETURNS uuid[] LANGUAGE sql STABLE AS $$
  SELECT COALESCE(string_to_array(NULLIF(current_setting('app.site_ids', true), ''), ',')::uuid[], ARRAY[]::uuid[])
$$;

ALTER TABLE iot.devices        ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.tags           ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.alarms         ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.field_entries  ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.field_source   ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.parallel_runs  ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.ai_outputs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.ai_draft_workrequests ENABLE ROW LEVEL SECURITY;
ALTER TABLE iot.alert_queue    ENABLE ROW LEVEL SECURITY;

-- Site-scoped policies for user-facing roles
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['devices','alarms','field_entries','field_source','parallel_runs','ai_outputs','ai_draft_workrequests','alert_queue'] LOOP
    EXECUTE format('CREATE POLICY %I ON iot.%I FOR SELECT TO iot_api, iot_ai, iot_report_ro USING (site_id = ANY (iot.fn_allowed_sites()))', t || '_site_sel', t);
    EXECUTE format('CREATE POLICY %I ON iot.%I FOR ALL TO iot_ingest USING (true) WITH CHECK (true)', t || '_ingest', t);
  END LOOP;
END $$;
CREATE POLICY tags_site_sel ON iot.tags FOR SELECT TO iot_api, iot_ai, iot_report_ro
  USING (EXISTS (SELECT 1 FROM iot.devices d WHERE d.id = tags.device_id AND d.site_id = ANY (iot.fn_allowed_sites())));
CREATE POLICY tags_ingest ON iot.tags FOR ALL TO iot_ingest USING (true) WITH CHECK (true);

-- Writes for the API role (rights chain already evaluated; still confined to allowed sites)
CREATE POLICY devices_api_w       ON iot.devices       FOR INSERT TO iot_api WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY devices_api_u       ON iot.devices       FOR UPDATE TO iot_api USING (site_id = ANY (iot.fn_allowed_sites())) WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY field_entries_api_w ON iot.field_entries FOR INSERT TO iot_api WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY field_source_api_w  ON iot.field_source  FOR INSERT TO iot_api WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY field_source_api_u  ON iot.field_source  FOR UPDATE TO iot_api USING (site_id = ANY (iot.fn_allowed_sites())) WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY parallel_runs_api_w ON iot.parallel_runs FOR INSERT TO iot_api WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY parallel_runs_api_u ON iot.parallel_runs FOR UPDATE TO iot_api USING (site_id = ANY (iot.fn_allowed_sites())) WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY alarms_api_u        ON iot.alarms        FOR UPDATE TO iot_api USING (site_id = ANY (iot.fn_allowed_sites())) WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY ai_outputs_api_u    ON iot.ai_outputs    FOR UPDATE TO iot_api USING (site_id = ANY (iot.fn_allowed_sites())) WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));

-- The AI can only INSERT, only into these tables, and alarms only as raised_by = 'ai'.
CREATE POLICY alarms_ai_ins        ON iot.alarms                 FOR INSERT TO iot_ai WITH CHECK (raised_by = 'ai' AND site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY ai_outputs_ai_ins    ON iot.ai_outputs             FOR INSERT TO iot_ai WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY ai_draft_wr_ai_ins   ON iot.ai_draft_workrequests  FOR INSERT TO iot_ai WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));
CREATE POLICY alert_queue_ai_ins   ON iot.alert_queue            FOR INSERT TO iot_ai WITH CHECK (site_id = ANY (iot.fn_allowed_sites()));

-- Readings: RLS is avoided on the compressed hypertable (Assumption A8); access is via security-barrier views.
CREATE VIEW iot.v_readings WITH (security_barrier = true) AS
SELECT r.tag_id, r.ts, r.value, r.quality, d.site_id, t.maps_to_field
FROM iot.readings r JOIN iot.tags t ON t.id = r.tag_id JOIN iot.devices d ON d.id = t.device_id
WHERE d.site_id = ANY (iot.fn_allowed_sites());

CREATE VIEW iot.v_readings_1h WITH (security_barrier = true) AS
SELECT a.*, d.site_id FROM iot.readings_1h a JOIN iot.tags t ON t.id = a.tag_id JOIN iot.devices d ON d.id = t.device_id
WHERE d.site_id = ANY (iot.fn_allowed_sites());

CREATE VIEW iot.v_readings_1d WITH (security_barrier = true) AS
SELECT a.*, d.site_id FROM iot.readings_1d a JOIN iot.tags t ON t.id = a.tag_id JOIN iot.devices d ON d.id = t.device_id
WHERE d.site_id = ANY (iot.fn_allowed_sites());

CREATE VIEW iot.v_field_live_secure WITH (security_barrier = true) AS
SELECT * FROM iot.v_field_live WHERE site_id = ANY (iot.fn_allowed_sites());
CREATE VIEW iot.v_field_effective_secure WITH (security_barrier = true) AS
SELECT * FROM iot.v_field_effective WHERE site_id = ANY (iot.fn_allowed_sites());

-- ---------------------------------------------------------------------------
-- Grants: deny by default
-- ---------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA iot FROM PUBLIC;
GRANT USAGE ON SCHEMA iot TO iot_ingest, iot_api, iot_ai, iot_report_ro;

GRANT SELECT ON iot.device_type, iot.protocol, iot.field_registry, iot.thresholds TO iot_api, iot_ai, iot_report_ro, iot_ingest;
GRANT EXECUTE ON FUNCTION iot.fn_allowed_sites(), iot.fn_threshold(text,text,uuid,jsonb,timestamptz), iot.fn_field_source(uuid,text,timestamptz) TO iot_api, iot_ai, iot_report_ro, iot_ingest;

-- ingest (edge services): raw readings, alarms engine, outbox, entries from devices
GRANT SELECT, INSERT ON iot.readings, iot.field_entries, iot.outbox, iot.alert_queue TO iot_ingest;
GRANT SELECT, INSERT, UPDATE ON iot.alarms, iot.sync_state, iot.idempotency_keys TO iot_ingest;
GRANT UPDATE (published_at) ON iot.outbox TO iot_ingest;
GRANT UPDATE (status, attempts, dispatched_at) ON iot.alert_queue TO iot_ingest;
GRANT SELECT ON iot.devices, iot.tags, iot.field_source, iot.parallel_runs TO iot_ingest;

-- API (user-facing, rights-gated)
GRANT SELECT, INSERT, UPDATE ON iot.devices, iot.field_source, iot.parallel_runs TO iot_api;
GRANT SELECT, INSERT ON iot.tags, iot.field_entries, iot.idempotency_keys, iot.outbox TO iot_api;
GRANT SELECT, UPDATE ON iot.alarms, iot.ai_outputs TO iot_api;
GRANT UPDATE (ack_by, ack_at, cleared_at) ON iot.alarms TO iot_api;
GRANT UPDATE (reviewed_by, reviewed_at, review_decision, review_note) ON iot.ai_outputs TO iot_api;
GRANT SELECT, INSERT ON iot.thresholds TO iot_api;
GRANT UPDATE (status, checker_id, decided_at, decision_note) ON iot.thresholds TO iot_api;
GRANT SELECT ON iot.ai_draft_workrequests, iot.alert_queue TO iot_api;
GRANT SELECT ON iot.v_readings, iot.v_readings_1h, iot.v_readings_1d, iot.v_field_live_secure, iot.v_field_effective_secure TO iot_api, iot_report_ro, iot_ai;

-- AI: read views only; INSERT-only into four tables. No UPDATE, no DELETE, nothing else.
GRANT SELECT ON iot.devices, iot.tags, iot.alarms TO iot_ai;
GRANT INSERT ON iot.alarms, iot.ai_outputs, iot.ai_draft_workrequests, iot.alert_queue TO iot_ai;
GRANT SELECT ON iot.ai_outputs TO iot_ai;
GRANT USAGE ON SEQUENCE iot.alert_queue_id_seq TO iot_ai, iot_ingest;

-- Reporting (cloud store -> MineVue)
GRANT SELECT ON iot.devices, iot.tags, iot.alarms, iot.ai_outputs TO iot_report_ro;

-- Explicitly nothing for any role: DELETE on any table, UPDATE on iot.field_entries / iot.readings.

-- ---------------------------------------------------------------------------
-- Gap report: sensor vs manual per UTC day for one parallel run.
-- Tolerance comes from the effective-dated setting 'gap.tolerance_pct' (migration 3), never a literal.
CREATE FUNCTION iot.fn_gap_report(p_run uuid)
RETURNS TABLE (day date, manual_value numeric, device_value numeric,
               abs_gap numeric, gap_pct numeric, tolerance_pct numeric, within_tolerance boolean)
LANGUAGE sql STABLE AS $$
  WITH run AS (SELECT * FROM iot.parallel_runs WHERE id = p_run),
  e AS (
    SELECT (x.observed_at AT TIME ZONE 'UTC')::date AS d, x.source, x.value, x.observed_at, r.agg_mode
    FROM run p
    JOIN iot.v_field_live x ON x.site_id = p.site_id AND x.field_key = p.field_key
                           AND x.observed_at >= p.started_at AND x.observed_at <= COALESCE(p.ended_at, 'infinity'::timestamptz)
    JOIN iot.field_registry r ON r.field_key = p.field_key
    WHERE x.source IN ('manual','device')
  ),
  a AS (
    SELECT d, source,
           CASE max(agg_mode) WHEN 'sum' THEN sum(value)
                              WHEN 'avg' THEN avg(value)
                              ELSE (array_agg(value ORDER BY observed_at DESC))[1] END AS v
    FROM e GROUP BY d, source
  ),
  p AS (
    SELECT d,
           max(v) FILTER (WHERE source = 'manual') AS m,
           max(v) FILTER (WHERE source = 'device') AS dv
    FROM a GROUP BY d
  )
  SELECT p.d, p.m, p.dv,
         p.dv - p.m,
         CASE WHEN p.m IS NULL OR p.m = 0 THEN NULL ELSE round(100 * (p.dv - p.m) / p.m, 3) END,
         t.value,
         CASE WHEN p.m IS NULL OR p.dv IS NULL OR t.value IS NULL THEN NULL
              WHEN p.m = 0 THEN p.dv = 0
              ELSE abs(100 * (p.dv - p.m) / p.m) <= t.value END
  FROM p CROSS JOIN run
  LEFT JOIN LATERAL iot.fn_threshold('gap.tolerance_pct', 'red', run.site_id,
                       jsonb_build_object('field', run.field_key), p.d::timestamptz) t ON true
  ORDER BY p.d
$$;
