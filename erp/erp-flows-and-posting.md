# ERP flows and posting

Doc: GAR-IT-001 Rev 01 (DRAFT)

The IoT layer **never writes a journal**. It emits a business event with an idempotency key. The MineOS posting engine (`fin.postingrules`) turns it into a **balanced** journal. If a rule is missing or the journal does not balance, the engine rejects with `fin.posting.rejected` and nothing is posted. I cannot see `fin.postingrules`, so the rule shapes below are contracts to be confirmed by the finance module owner (A1). Account **roles** are named, not account numbers.

## Flow table

| # | Source | Target ERP module | Cadence | Event / subject | Posting rule key (proposed) | Debit / Credit roles (illustrative) |
|---|---|---|---|---|---|---|
| F1 | Weighbridge (inbound) | Goods receipt (`ims`) | real time | `weighbridge.ticket.completed` -> `ims.movement.requested` (type GR) | `GR.WEIGHBRIDGE` | Dr Inventory (item class) / Cr GR-IR clearing |
| F2 | Weighbridge (outbound) | Goods issue / dispatch (`ims`) | real time | same, type GI | `GI.WEIGHBRIDGE` | Dr Cost of sales or consumption / Cr Inventory |
| F3 | Fleet telematics + payload | Mine production | per shift | `mine.production.reported` | `PROD.MINE.SHIFT` | Dr Stockpile / ROM inventory / Cr Mining WIP |
| F4 | PI historian | Process orders | hourly then daily | `iot.reading.recorded` -> process order confirmation | `PROC.ORDER.CONF` | Dr Process WIP / Cr Raw material and reagent inventory |
| F5 | PI historian | Maintenance | hourly/daily | `maint.meter.read` (run hours) | none (statistical) | no journal; updates `maint.meters` and PM due |
| F6 | LIMS | Quality, met accounting, purchasing | per sample | `lims.sample.resulted` | `QUAL.SAMPLE` (met accounting adjustments) | accounts per met accounting module |
| F7 | Biometric | HR / payroll attendance | daily | `hr.attendance.captured` | none (payroll consumes attendance) | no journal at capture |
| F8 | Meter readings (power, hours) | `maint.meters` | per reading | `maint.meter.read` | none | no journal |
| F10 | LME price feed | Sales, treasury | daily | `market.price.published` | none (reference data) | `price.daily` is imported (`source = import`), versioned, **never hand-edited**; a correction is a new effective-dated price |
| F11 | Banks | Treasury | daily | `treasury.statement.received` / payment files | `TRSY.BANK.STMT` | statement lines to bank reconciliation; payment files are produced by treasury, not by this layer |
| F9 | Diesel nozzle (RFID) | `ims.movements` linked to a work order | per dispense | `ims.movement.requested` (type GI-FUEL, `work_order_ref`) | `GI.FUEL.WO` | Dr Maintenance/operating cost (work order) / Cr Inventory diesel |

See also `maintenance-fuel-links.md` (meters, work orders, downtime, fuel reconciliation, gate document check).

## Contract of `ims.movement.requested` (proposal)

```json
{
  "movement_type": "GI-FUEL",
  "item": "DSL-001",
  "qty": 183.4,
  "uom": "L",
  "work_order_ref": "WO-2026-004512",
  "cost_centre": "CC-HAUL-02",
  "source": "device",
  "source_ref": {"device": "dsl-nz01", "tag": "dsl-nz01-dispense", "ts": "2026-12-02T06:20:11Z"},
  "idempotency_key": "01J9ZP9K...",
  "site": "site-a",
  "currency_basis": "company base currency (conversion by the posting engine)"
}
```

Rules:
- **No manual weight**: for F1/F2 the quantity field is `ims.movement.net_weight_kg` fed from the weighbridge. The `iot.field_entries` trigger refuses manual entry once the field is device-fed. Exception path: fallback while the indicator is silent, flagged `source = manual` and visible in reports.
- **Corrections** are reversal plus new entry: a wrong ticket produces a reversing movement request and a new one, each with its own idempotency key. Posted journals are never edited or deleted.
- **Multi-company, multi-site, multi-currency, mineral-agnostic**: payloads carry company and site; amounts are in quantities, and valuation/currency is resolved by the posting engine from item and company master data; no mineral names are hard-coded (item master codes only).
- **One master code per thing**: `item`, `asset_code`, `device`, `cost_centre`, `work_order_ref` are master codes from the owning module.

## Balance guarantee (tested)

For every journal the posting engine returns for a request: `SUM(debit) = SUM(credit)` per currency, with the source event id and idempotency key on every line. A replay of the same event creates no second journal (T-ERP-02). The test is specified in `tests/test-plan.md`; its fixtures need the real posting engine, which was not available to me.

## Open points for module owners (O1, O2)

1. Confirm event/command contracts and posting rule keys with the finance and ims owners.
2. Decide posting mode: post at the edge (works offline, journals sync later) or post in cloud only. Recommendation: **edge-first, per spec**, with journals held pending until the cloud reconciles; needs the finance owner's agreement on period-close behaviour.
