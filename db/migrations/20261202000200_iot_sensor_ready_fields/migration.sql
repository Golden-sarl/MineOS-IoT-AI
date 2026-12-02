-- GAR-IT-001 Rev 01 (DRAFT) | migration 2 of 3: sensor-ready fields, idempotency, outbox, parallel run

-- ---------------------------------------------------------------------------
-- Idempotency (every write carries a key) and edge->cloud outbox
-- ---------------------------------------------------------------------------
CREATE TABLE iot.idempotency_keys (
  scope         text        NOT NULL,                 -- e.g. 'POST /api/v1/readings:batch'
  key           text        NOT NULL,
  request_hash  text        NOT NULL,                 -- same key + different body => 422, never silently accepted
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE iot.outbox (                              -- written in the same transaction as the business row
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subject         text        NOT NULL CHECK (subject ~ '^[a-z0-9]+\.[a-z0-9]+\.[a-z0-9]+$'),  -- domain.entity.action
  site_id         uuid        NOT NULL,
  idempotency_key text        NOT NULL,               -- becomes Nats-Msg-Id
  payload         jsonb       NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  UNIQUE (site_id, idempotency_key, subject)
);
CREATE INDEX outbox_unpublished_idx ON iot.outbox (id) WHERE published_at IS NULL;

CREATE TABLE iot.sync_state (                          -- one row per (site, consumer) on the cloud side
  site_id       uuid NOT NULL,
  consumer      text NOT NULL,
  last_stream_seq bigint NOT NULL DEFAULT 0,
  last_event_ts timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (site_id, consumer)
);

-- ---------------------------------------------------------------------------
-- Which source feeds which field, effective-dated, maker-checker
-- ---------------------------------------------------------------------------
CREATE TABLE iot.field_source (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id        uuid NOT NULL,
  field_key      text NOT NULL REFERENCES iot.field_registry(field_key),
  source         text NOT NULL CHECK (source IN ('manual','device','calculated','import')),
  tag_id         uuid REFERENCES iot.tags(id),
  calc_ref       text,                                 -- name of the calculation when source = calculated
  effective_from timestamptz NOT NULL,
  requested_by   uuid NOT NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  approved_by    uuid,
  approved_at    timestamptz,
  CHECK (source <> 'device'     OR tag_id  IS NOT NULL),
  CHECK (source <> 'calculated' OR calc_ref IS NOT NULL),
  CHECK (approved_by IS NULL OR approved_by <> requested_by),   -- maker <> checker
  UNIQUE (site_id, field_key, effective_from)
);

-- Source in force at a point in time. No approved row => manual (the safe default).
CREATE FUNCTION iot.fn_field_source(p_site uuid, p_field text, p_at timestamptz)
RETURNS TABLE (source text, tag_id uuid)
LANGUAGE sql STABLE AS $$
  (SELECT s.source, s.tag_id
   FROM iot.field_source s
   WHERE s.site_id = p_site AND s.field_key = p_field
     AND s.approved_by IS NOT NULL AND s.effective_from <= p_at
   ORDER BY s.effective_from DESC
   LIMIT 1)
  UNION ALL
  SELECT 'manual', NULL::uuid
  WHERE NOT EXISTS (
    SELECT 1 FROM iot.field_source s
    WHERE s.site_id = p_site AND s.field_key = p_field
      AND s.approved_by IS NOT NULL AND s.effective_from <= p_at)
$$;

-- ---------------------------------------------------------------------------
-- Parallel run (4-8 weeks): device alongside manual, then a gap report
-- ---------------------------------------------------------------------------
CREATE TABLE iot.parallel_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       uuid NOT NULL,
  field_key     text NOT NULL REFERENCES iot.field_registry(field_key),
  tag_id        uuid NOT NULL REFERENCES iot.tags(id),
  started_at    timestamptz NOT NULL,
  planned_end   timestamptz NOT NULL,
  ended_at      timestamptz,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  decision      text CHECK (decision IN ('cutover','extend','abandon')),
  opened_by     uuid NOT NULL,
  closed_by     uuid,
  CHECK (planned_end >= started_at + INTERVAL '28 days' AND planned_end <= started_at + INTERVAL '56 days'),
  CHECK (status = 'open' OR (decision IS NOT NULL AND closed_by IS NOT NULL AND closed_by <> opened_by))
);
CREATE UNIQUE INDEX parallel_runs_one_open_idx ON iot.parallel_runs (site_id, field_key) WHERE status = 'open';

-- ---------------------------------------------------------------------------
-- Unified landing table for operational field values (manual | device | calculated | import).
-- Append-only. Correction = reversal row + new row. Posted data is never edited or deleted.
-- ---------------------------------------------------------------------------
CREATE TABLE iot.field_entries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL,
  site_id         uuid NOT NULL,
  field_key       text NOT NULL REFERENCES iot.field_registry(field_key),
  observed_at     timestamptz NOT NULL,
  value           numeric NOT NULL,
  uom             text NOT NULL,
  source          text NOT NULL CHECK (source IN ('manual','device','calculated','import')),
  tag_id          uuid REFERENCES iot.tags(id),
  is_shadow       boolean NOT NULL DEFAULT false,   -- parallel-run value that is NOT the book of record
  idempotency_key text NOT NULL,
  entered_by      uuid,                             -- NULL for device / calculated
  created_at      timestamptz NOT NULL DEFAULT now(),
  reversal_of_id     uuid REFERENCES iot.field_entries(id),
  reversal_reason text,
  CHECK (source <> 'device' OR tag_id IS NOT NULL),
  CHECK (source <> 'manual' OR entered_by IS NOT NULL OR reversal_of_id IS NOT NULL),
  CHECK (reversal_of_id IS NULL OR reversal_reason IS NOT NULL),
  UNIQUE (site_id, idempotency_key)
);
CREATE UNIQUE INDEX field_entries_one_reversal_idx ON iot.field_entries (reversal_of_id) WHERE reversal_of_id IS NOT NULL;
CREATE INDEX field_entries_lookup_idx ON iot.field_entries (site_id, field_key, observed_at DESC);

CREATE FUNCTION iot.trg_field_entries_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iot.field_entries is append-only: post a reversal and a new entry instead (op=%)', TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER field_entries_no_update BEFORE UPDATE OR DELETE ON iot.field_entries
  FOR EACH ROW EXECUTE FUNCTION iot.trg_field_entries_immutable();
CREATE TRIGGER field_entries_no_truncate BEFORE TRUNCATE ON iot.field_entries
  FOR EACH STATEMENT EXECUTE FUNCTION iot.trg_field_entries_immutable();

-- Enforce "same field, switchable source": the entry's source must match the source in force,
-- except (a) during an open parallel run (the non-book source is stored as shadow) and
-- (b) manual fallback while the field's device has an open silent_device alarm.
CREATE FUNCTION iot.trg_field_entries_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cur_source text; cur_tag uuid; in_parallel boolean; device_silent boolean; orig_shadow boolean;
BEGIN
  IF NEW.reversal_of_id IS NOT NULL THEN
    SELECT is_shadow INTO orig_shadow FROM iot.field_entries WHERE id = NEW.reversal_of_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'reversal target % not found', NEW.reversal_of_id; END IF;
    NEW.is_shadow := orig_shadow;
    RETURN NEW;
  END IF;

  SELECT f.source, f.tag_id INTO cur_source, cur_tag FROM iot.fn_field_source(NEW.site_id, NEW.field_key, NEW.observed_at) f;

  IF NOT EXISTS (SELECT 1 FROM iot.field_registry r WHERE r.field_key = NEW.field_key AND NEW.source = ANY (r.allowed_sources)) THEN
    RAISE EXCEPTION 'source % not allowed for field %', NEW.source, NEW.field_key;
  END IF;

  SELECT EXISTS (SELECT 1 FROM iot.parallel_runs p
                 WHERE p.site_id = NEW.site_id AND p.field_key = NEW.field_key
                   AND p.status = 'open' AND NEW.observed_at >= p.started_at) INTO in_parallel;

  IF NEW.source = cur_source THEN
    NEW.is_shadow := false;
  ELSIF in_parallel AND NEW.source IN ('manual','device') THEN
    NEW.is_shadow := true;
  ELSIF NEW.source = 'manual' AND cur_source = 'device' THEN
    SELECT EXISTS (SELECT 1 FROM iot.alarms a
                   WHERE a.tag_id = cur_tag AND a.type = 'silent_device' AND a.cleared_at IS NULL) INTO device_silent;
    IF NOT device_silent THEN
      RAISE EXCEPTION 'field % is device-fed at site %; manual entry refused (no open silent_device alarm)', NEW.field_key, NEW.site_id;
    END IF;
    NEW.is_shadow := false;
  ELSE
    RAISE EXCEPTION 'field % is % -fed at site %; % entry refused', NEW.field_key, cur_source, NEW.site_id, NEW.source;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER field_entries_source_check BEFORE INSERT ON iot.field_entries
  FOR EACH ROW EXECUTE FUNCTION iot.trg_field_entries_source();

-- Live = not reversed, not itself a reversal. Effective = live and book-of-record.
-- Reports, MineVue and posting rules read ONLY v_field_effective: when a field switches from manual to device
-- nothing downstream changes.
CREATE VIEW iot.v_field_live AS
SELECT e.* FROM iot.field_entries e
WHERE e.reversal_of_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM iot.field_entries r WHERE r.reversal_of_id = e.id);

CREATE VIEW iot.v_field_effective AS
SELECT * FROM iot.v_field_live WHERE NOT is_shadow;
