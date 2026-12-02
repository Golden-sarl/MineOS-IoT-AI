-- GAR-IT-001 Rev 01 (DRAFT) | Default threshold proposals.
-- Inserted as status = 'pending' so a human checker in the Control Centre must approve them (maker-checker).
-- Until approved the alarm engine finds no limit and raises nothing for that rule (fail-closed, noisy in the runbook).
-- Usage:  psql -v company_id=<uuid> -f default_thresholds_PENDING_APPROVAL.sql
-- Maker is the fixed 'seed' identity; checker must be a real person (CHECK maker <> checker).

\set seed_maker '00000000-0000-0000-0000-000000000001'

INSERT INTO iot.thresholds
  (company_id, site_id, rule_key, level, scope_type, scope_ref, comparator, value, value2, uom, effective_from, status, maker_id, decision_note)
VALUES
  -- FROM THE SPEC: days-of-cover red below 7, amber below 15 (acid, diesel, spares)
  (:'company_id', NULL, 'stock.days_of_cover', 'amber', 'global', NULL, 'lt', 15, NULL, 'days', now(), 'pending', :'seed_maker', 'From spec'),
  (:'company_id', NULL, 'stock.days_of_cover', 'red',   'global', NULL, 'lt',  7, NULL, 'days', now(), 'pending', :'seed_maker', 'From spec'),

  -- PROPOSED STARTING VALUES. Not in the spec. Site engineers must confirm or change before approval.
  (:'company_id', NULL, 'device.silent',            'amber', 'global', NULL, 'multiple_gt', 2,  NULL, 'x expected_interval', now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'device.silent',            'red',   'global', NULL, 'multiple_gt', 3,  NULL, 'x expected_interval', now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'device.stuck',             'red',   'global', NULL, 'minutes_gt',  120, NULL, 'minutes unchanged',    now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'entry.missing',            'amber', 'global', NULL, 'minutes_gt',  30,  NULL, 'minutes after due',    now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'entry.missing',            'red',   'global', NULL, 'minutes_gt',  120, NULL, 'minutes after due',    now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'device.calibration_due',   'amber', 'global', NULL, 'lt',          30,  NULL, 'days to due',          now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'device.calibration_due',   'red',   'global', NULL, 'lt',          0,   NULL, 'days to due',          now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'gap.tolerance_pct',        'red',   'global', NULL, 'abs_pct_gt',  2,   NULL, '%',                    now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'anomaly.diesel_specific_consumption', 'red', 'global', NULL, 'abs_pct_gt', 10, NULL, '% from baseline', now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'anomaly.flow_vs_level',    'red',   'global', NULL, 'abs_pct_gt',  5,   NULL, '% mass-balance gap',   now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'alert.escalate_after',     'red',   'global', NULL, 'minutes_gt',  30,  NULL, 'minutes to area head', now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'entry.missing', 'red', 'field', 'process.mill.feed_tonnes', 'minutes_gt', 120, NULL, 'minutes without reading (ball mill example from master prompt)', now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'recon.diesel_tank', 'red', 'global', NULL, 'abs_pct_gt', 1, NULL, '% of throughput', now(), 'pending', :'seed_maker', 'PROPOSED'),
  (:'company_id', NULL, 'gate.doc_cache_freshness', 'red', 'global', NULL, 'minutes_gt', 60, NULL, 'minutes before document cache is treated as stale', now(), 'pending', :'seed_maker', 'PROPOSED');
