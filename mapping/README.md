# Tag-to-field mapping

`tag-to-field-mapping.csv` is the seed for `iot.field_registry` (the field side) and `iot.tags.maps_to_field` (the tag side). One row per tag template; `{placeholder}` is replaced by the device master code at commissioning.

How a field switches source (the sensor-ready rule):

1. Every field in the registry is `manual` by default. `iot.fn_field_source()` returns `manual` until an approved `iot.field_source` row says otherwise.
2. Commissioning: create device + tag, set `maps_to_field`, open a **parallel run** (4 to 8 weeks, enforced by a CHECK). Manual stays the book of record. Device values land in `iot.field_entries` with `is_shadow = true`.
3. Gap report: `iot.fn_gap_report(run_id)` gives sensor vs manual per day with the tolerance from the approved setting `gap.tolerance_pct`.
4. Cutover: a second person approves a new `iot.field_source` row (`source = 'device'`, effective-dated). From that moment device values are the book of record. Manual entry is refused unless the device has an open `silent_device` alarm (continuity fallback).
5. Reports, MineVue and posting rules read `iot.v_field_effective` only, so they do not change at cutover.

`mode`: `telemetry` = periodic value, subject to silent-device / stuck rules (`expected_interval_s`); `event` = business event, no interval rule, but completeness is checked by reconciliation (e.g. nozzle totaliser vs sum of dispenses).

Field naming `module.entity.field` is a **proposal** (Assumption A2). Rename to match the existing MineOS field dictionary before commissioning; only this CSV and the registry rows change.
