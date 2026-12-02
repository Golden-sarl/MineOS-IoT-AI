# Maintenance and fuel links

Doc: GAR-IT-001 Rev 01 (DRAFT) · Added in Rev 01 from the master prompt, section 8

Same contract rules as `erp-flows-and-posting.md`: events and APIs only, no module reads another module's tables, one idempotency key per write, corrections by reversal plus new entry. `maint.*` and `ims.*` payloads are proposals for their owners (A1).

## 1. Meters

| Rule | Behaviour |
|---|---|
| `maint.meters` readings feed `iot.readings` | the edge publishes `maint.meter.read`; the meter value is also stored as a tag (run hours, kWh) so trends and AI can use it |
| Range checks | a reading lower than the previous accepted reading of a totaliser/run-hour counter (negative delta) is **rejected** to the DLQ with reason `negative_delta`; a roll-over or meter replacement needs a supervisor override (reason, photo) and a new meter baseline |
| Telematics fuel | fuel per hour and per km are calculated fields (`source = calculated`) from fuel dispensed (RFID nozzle) and telematics hours/km |
| Source rule | run hours and kWh are sensor-ready fields like any other: manual until cutover (4 weeks within tolerance), then device |

## 2. Work orders and downtime

| Trigger | Result | Event |
|---|---|---|
| A failed checklist point (mobile) | a work order is created in `maint` | `maint.checklist.failed` -> `maint.workorder.created` |
| A work order of type breakdown opens | a downtime event is opened automatically for the asset | `maint.workorder.created` -> `maint.downtime.opened`; closes on `maint.workorder.closed` |
| AI predictive maintenance | **draft** work request only (`iot.ai_draft_workrequests`), never a work order | `ai.workrequest.drafted` |
| AI summary on a work order | read-only text from the work order history, shown in MineVue and the mobile app, stored as `ai_outputs(kind='assistant_answer')` | n/a |

MineVue shows availability, MTBF and backlog from the reporting store (`rpt`), using the KPI dictionary definitions. Those formulas live in the KPI dictionary, not here.

## 3. Fuel

- Fuel is issued only by an **RFID nozzle tag per machine**. The dispense event carries machine, litres, time, nozzle, tank; the posting engine books issue to the work order or cost centre (flow F9).
- **Daily tank reconciliation**: opening level + deliveries - dispensed - closing level = unexplained loss. The result is a calculated field `ims.diesel.recon_loss_l` (source `calculated`) and raises `ims.tank.reconciled`; a loss above the approved setting `recon.diesel_tank` raises an alarm to supervisor and area head.
- Nozzle totaliser vs sum of dispense events detects missed events (mapping CSV).
- A dispense with an unknown or blocked RFID tag is refused at the nozzle and logged; it does not create a movement.

## 4. Assets, tags and gate

- Assets carry **QR/RFID tags** that resolve to the asset master code. Scanning identifies the asset in mobile capture and at the gate.
- **Expired asset documents block the vehicle at the gate**: the gate service checks the document status from the owning module (event `asset.document.expired` keeps a local read model) before it opens the boom; on expired documents it publishes `security.gate.denied` and the boom stays closed. An override needs a named supervisor, reason and photo (`iot.overrides`) and alerts management.
- Because no module reads another module's tables, the gate keeps a local cache fed by events. If the cache is older than its freshness setting the decision is **deny** (fail-closed) with a supervisor override path.

## 5. Alarms added

See `alarms/alarm-rules.yaml`: `meter.negative_delta`, `recon.diesel_tank`, `gate.asset_documents`, and the 2-hour ball-mill missing-entry example.
