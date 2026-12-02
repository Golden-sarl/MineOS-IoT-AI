-- GAR-IT-001 Rev 01 (DRAFT) | MineOS IoT layer | migration 1 of 3: core schema
-- Target: PostgreSQL 15+ with TimescaleDB 2.11+ (see README, Assumptions A7/A8).
-- Forward-only in production. rollback.sql in this folder is for dev/staging only.

CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE SCHEMA IF NOT EXISTS iot;

-- ---------------------------------------------------------------------------
-- Lookups (rows, not CHECK lists, so new device types need data, not a migration)
-- ---------------------------------------------------------------------------
CREATE TABLE iot.device_type (
  code        text PRIMARY KEY,
  category    text NOT NULL CHECK (category IN ('sensor','integration')),
  priority    smallint NOT NULL CHECK (priority BETWEEN 1 AND 3),  -- P1/P2/P3 build order
  description text NOT NULL
);

CREATE TABLE iot.protocol (
  code        text PRIMARY KEY,
  description text NOT NULL
);

INSERT INTO iot.protocol (code, description) VALUES
  ('modbus_tcp', 'Modbus TCP via IoT gateway'),
  ('modbus_rtu', 'Modbus RTU (serial) via IoT gateway'),
  ('opcua',      'OPC UA via IoT gateway'),
  ('rs232_ip',   'RS-232 or serial-over-IP (e.g. weighbridge indicators) via IoT gateway'),
  ('mqtt_native','Device publishes MQTT directly to the site broker (OT VLAN only)'),
  ('api_pull',   'Gateway pulls from an on-site system API (LIMS, PI historian, biometric, telematics base station)');

INSERT INTO iot.device_type (code, category, priority, description) VALUES
  ('weighbridge_indicator','sensor',1,'Weighbridge indicator / load cell controller'),
  ('anpr_camera',          'sensor',1,'Automatic number-plate recognition camera'),
  ('gate_boom',            'sensor',1,'Gate boom controller'),
  ('rfid_reader',          'sensor',1,'RFID reader (gate / vehicle / nozzle tag)'),
  ('diesel_tank_probe',    'sensor',1,'Diesel tank level / temperature probe'),
  ('rfid_nozzle',          'sensor',1,'RFID-authorised diesel dispensing nozzle with meter'),
  ('acid_tank_level',      'sensor',1,'Acid / reagent tank level'),
  ('dosing_flowmeter',     'sensor',1,'Acid / reagent dosing flowmeter'),
  ('dewatering_flowmeter', 'sensor',2,'Dewatering flowmeter'),
  ('sump_level',           'sensor',2,'Sump level sensor'),
  ('pump_status',          'sensor',2,'Pump run / trip / fault status'),
  ('belt_scale',           'sensor',2,'Ball mill feed belt scale'),
  ('run_hour_counter',     'sensor',2,'Run-hour counter (mill, generator, pump)'),
  ('ph_probe',             'sensor',2,'Leach / SX / EW pH probe'),
  ('process_flowmeter',    'sensor',2,'Leach / SX / EW process flowmeter'),
  ('rectifier',            'sensor',2,'EW rectifier (current, voltage)'),
  ('power_meter',          'sensor',2,'Electrical power / energy meter'),
  ('vibration_sensor',     'sensor',2,'Vibration sensor (predictive maintenance input)'),
  ('fleet_telematics',     'sensor',3,'Fleet telematics unit'),
  ('payload_sensor',       'sensor',3,'Truck / loader payload sensor'),
  ('pi_historian',         'integration',2,'PI historian feed'),
  ('lims',                 'integration',2,'LIMS sample results feed'),
  ('biometric_terminal',   'integration',2,'Biometric attendance terminal');

-- ---------------------------------------------------------------------------
-- Sensor-ready field registry: every operational field says where its value may come from
-- ---------------------------------------------------------------------------
CREATE TABLE iot.field_registry (
  field_key        text PRIMARY KEY,                 -- module.entity.field, e.g. ims.diesel.issue_litres
  module           text NOT NULL,
  description      text NOT NULL,
  uom              text NOT NULL,
  agg_mode         text NOT NULL DEFAULT 'sum' CHECK (agg_mode IN ('sum','avg','last')),
  allowed_sources  text[] NOT NULL DEFAULT ARRAY['manual','device','calculated','import'],
  expected_manual_interval_s integer CHECK (expected_manual_interval_s > 0), -- drives missing-entry alarm
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (allowed_sources <@ ARRAY['manual','device','calculated','import'])
);

-- ---------------------------------------------------------------------------
-- iot.devices / iot.tags / iot.readings / iot.alarms  (as specified)
-- ---------------------------------------------------------------------------
CREATE TABLE iot.devices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL,
  site_id          uuid NOT NULL,                    -- FK to the MineOS site master added in integration step (A3)
  area_id          uuid,                             -- needed for the rights chain (area level)
  code             text NOT NULL,                    -- one master code per thing
  type             text NOT NULL REFERENCES iot.device_type(code),
  location         text NOT NULL,
  protocol         text NOT NULL REFERENCES iot.protocol(code),
  calibration_due  date,
  status           text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','retired')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  UNIQUE (company_id, code)
);
CREATE INDEX devices_site_idx ON iot.devices (site_id, type);
CREATE INDEX devices_calibration_idx ON iot.devices (calibration_due) WHERE status = 'active';

CREATE TABLE iot.tags (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id           uuid NOT NULL REFERENCES iot.devices(id),
  code                text NOT NULL UNIQUE,          -- master code, used in the MQTT topic
  measure             text NOT NULL,                 -- e.g. level, flow, net_weight, ph
  uom                 text NOT NULL,
  maps_to_field       text REFERENCES iot.field_registry(field_key),
  scale               numeric NOT NULL DEFAULT 1,
  offset_val          numeric NOT NULL DEFAULT 0,
  expected_interval_s integer CHECK (expected_interval_s > 0), -- basis of silent-device rule (event tags: NULL)
  plausible_min       double precision,
  plausible_max       double precision,
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tags_device_idx ON iot.tags (device_id);
CREATE INDEX tags_field_idx  ON iot.tags (maps_to_field) WHERE maps_to_field IS NOT NULL;

CREATE TABLE iot.readings (
  tag_id       uuid        NOT NULL REFERENCES iot.tags(id),
  ts           timestamptz NOT NULL,                 -- device event time
  value        double precision NOT NULL,
  quality      smallint    NOT NULL DEFAULT 0 CHECK (quality IN (0,1,2)), -- 0 good, 1 uncertain, 2 bad
  ingested_at  timestamptz NOT NULL DEFAULT now(),   -- lets us measure offline lag
  PRIMARY KEY (tag_id, ts)                           -- natural idempotency: replays are ON CONFLICT DO NOTHING
);
SELECT create_hypertable('iot.readings', 'ts', chunk_time_interval => INTERVAL '1 day');

ALTER TABLE iot.readings SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'tag_id',
  timescaledb.compress_orderby   = 'ts DESC'
);
SELECT add_compression_policy('iot.readings', INTERVAL '7 days');   -- compressed after 7 days
SELECT add_retention_policy ('iot.readings', INTERVAL '2 years');   -- raw kept 2 years

-- Hourly and daily continuous aggregates (kept permanently: NO retention policy on them).
-- Only good-quality readings are aggregated. sum+n are stored so daily means are exact.
CREATE MATERIALIZED VIEW iot.readings_1h
WITH (timescaledb.continuous) AS
SELECT tag_id,
       time_bucket(INTERVAL '1 hour', ts) AS bucket,
       sum(value)          AS sum_value,
       count(*)            AS n,
       min(value)          AS min_value,
       max(value)          AS max_value,
       last(value, ts)     AS last_value
FROM iot.readings
WHERE quality = 0
GROUP BY tag_id, time_bucket(INTERVAL '1 hour', ts)
WITH NO DATA;

CREATE MATERIALIZED VIEW iot.readings_1d
WITH (timescaledb.continuous) AS
SELECT tag_id,
       time_bucket(INTERVAL '1 day', bucket) AS bucket,
       sum(sum_value)        AS sum_value,
       sum(n)                AS n,
       min(min_value)        AS min_value,
       max(max_value)        AS max_value,
       last(last_value, bucket) AS last_value
FROM iot.readings_1h
GROUP BY tag_id, time_bucket(INTERVAL '1 day', bucket)
WITH NO DATA;

-- start_offset MUST stay well inside the 2-year raw retention, otherwise a refresh would
-- rebuild buckets from dropped raw data and erase permanent history.
SELECT add_continuous_aggregate_policy('iot.readings_1h',
  start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '15 minutes');
SELECT add_continuous_aggregate_policy('iot.readings_1d',
  start_offset => INTERVAL '7 days', end_offset => INTERVAL '1 day',  schedule_interval => INTERVAL '1 hour');

CREATE TABLE iot.alarms (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL,
  site_id       uuid NOT NULL,                        -- denormalised for RLS
  tag_id        uuid REFERENCES iot.tags(id),         -- NULL only for missing_entry / days_of_cover (field or item scoped)
  type          text NOT NULL CHECK (type IN ('threshold','silent_device',   -- from the spec
                                              'stuck_sensor','anomaly','missing_entry','days_of_cover','calibration_due')), -- extensions: A5
  rule_key      text NOT NULL,                        -- points at alarms/alarm-rules.yaml
  severity      text NOT NULL CHECK (severity IN ('info','amber','red')),
  scope_ref     text,                                 -- field_key or item master code when tag_id is NULL
  raised_at     timestamptz NOT NULL DEFAULT now(),
  cleared_at    timestamptz,
  raised_by     text NOT NULL DEFAULT 'rule' CHECK (raised_by IN ('rule','ai','user')),
  ai_output_id  uuid,                                 -- FK added in migration 3
  ack_by        uuid,
  ack_at        timestamptz,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key    text NOT NULL,                        -- one open alarm per (rule, subject)
  CHECK (cleared_at IS NULL OR cleared_at >= raised_at),
  CHECK (tag_id IS NOT NULL OR scope_ref IS NOT NULL)
);
CREATE UNIQUE INDEX alarms_one_open_idx ON iot.alarms (dedupe_key) WHERE cleared_at IS NULL;
CREATE INDEX alarms_site_open_idx ON iot.alarms (site_id, raised_at DESC) WHERE cleared_at IS NULL;
