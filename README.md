# MineOS IoT and AI layer (modules of MineOS)

**GAR-IT-001 Rev 00 (DRAFT)** · Golden African Resources · MineOS and MineVue by Infinite Pixel · 2 December 2026

Sensors and phones talk only to the **site edge server**. Path: devices → IoT gateway (Modbus, OPC UA, RS-232/IP) → MQTT broker → edge services → NATS JetStream → cloud reporting store → MineVue. Edge-first, offline-first, no inbound ports, every write idempotent. See [architecture.svg](architecture.svg).

## Index

| Deliverable | File |
|---|---|
| Schema and migrations (schema `iot`, TimescaleDB) | [db/migrations/](db/migrations) (3 migrations + dev rollbacks) · [db/seed/default_thresholds_PENDING_APPROVAL.sql](db/seed/default_thresholds_PENDING_APPROVAL.sql) · [db/prisma/schema.prisma](db/prisma/schema.prisma) |
| MQTT topic map | [mqtt/topic-map.md](mqtt/topic-map.md) |
| Tag-to-field mapping | [mapping/tag-to-field-mapping.csv](mapping/tag-to-field-mapping.csv) · [mapping/README.md](mapping/README.md) |
| Alarm rules | [alarms/alarm-rules.yaml](alarms/alarm-rules.yaml) |
| NATS subjects and streams | [nats/subjects.md](nats/subjects.md) · [nats/streams.json](nats/streams.json) |
| API spec (OpenAPI 3.1, `/api/v1`) | [api/openapi.yaml](api/openapi.yaml) |
| ERP flows and posting | [erp/erp-flows-and-posting.md](erp/erp-flows-and-posting.md) |
| AI layer | [ai/ai-layer-spec.md](ai/ai-layer-spec.md) |
| Security, rights, cloud switch | [security/security-and-rights.md](security/security-and-rights.md) |
| Tests (offline/sync, security, data, AI, ERP) | [tests/test-plan.md](tests/test-plan.md) · [tests/sql/iot_schema_tests.sql](tests/sql/iot_schema_tests.sql) |
| Runbook | [runbook/runbook.md](runbook/runbook.md) |
| Owner | [OWNERS.md](OWNERS.md) |
| Branded Word report (GAR report template, 5 pages) | [GAR-IT-001_MineOS_IoT_AI_Report_Rev00.docx](GAR-IT-001_MineOS_IoT_AI_Report_Rev00.docx) |

Build order (from the spec): **P1** weighbridge + ANPR, gate boom/RFID, diesel tank probes + RFID nozzles, acid/reagent level + dosing flowmeters · **P2** dewatering, ball mill belt scales + run hours, leach/SX/EW, power meters · **P3** fleet telematics and payload. Device types carry this priority in `iot.device_type`.

## How the main rules are met

| Spec rule | Where |
|---|---|
| Raw 2 years, compressed after 7 days, 1h/1d aggregates permanent | migration 1 (policies; no retention on aggregates; refresh windows kept inside raw retention) |
| Source = manual / device / calculated, same field switches | `iot.field_registry`, `iot.field_source`, `iot.field_entries`, `iot.v_field_effective` (migration 2); reports read only the effective view |
| 4 to 8 week parallel run + gap report | `iot.parallel_runs` (CHECK 28 to 56 days), `iot.fn_gap_report()` |
| Idempotency on every write; `domain.entity.action` subjects | `Idempotency-Key` in API, `iot.idempotency_keys`, outbox subject CHECK, `Nats-Msg-Id` |
| Thresholds effective-dated, maker-checker, never hard-coded | `iot.thresholds` + `iot.fn_threshold()`; `alarm-rules.yaml` contains no limits; defaults seeded as *pending* |
| AI writes only alarms, alert queues, draft work requests; full audit | role `iot_ai` grants + RLS + CHECKs; `iot.ai_outputs` immutable audit trail |
| Corrections = reversal + new entry; no edit/delete of posted data | append-only triggers on `iot.field_entries`; no DELETE grants |
| Rights fail-closed | RLS on `app.site_ids` (empty = zero rows) + API guard for area/shift/device |
| Missing-entry and silent-device alarms to supervisor and area head | `alarm-rules.yaml` (`device.silent`, `entry.missing`), `iot.alert_queue` → `ctl.alertroutes` |
| No inbound ports, vault, cloud switch 30 min, RPO 5 min | security doc section 1, 3, 4 and runbook section 6 |

## Brand and document look

The zip `GAR_Brand_Final_v1.0.zip` was extracted into its own folder, `D:\d\GAR_Brand_Final_v1.0_extracted` (untouched, brand package only). From it I used: palette (blue `#0A5C9E`, navy `#0B1220`, gold `#B8925C`, sand `#D7C7A2`, copper `#B87333`, grey `#EEF1F5`), Figtree typeface, the document-number pattern `GAR-[DEPT]-[000] Rev [00]` and the "Key point" callout pattern from `03_Report_Inner_Page_A4.svg`. Documents here are Markdown (source of truth for engineers); the diagram uses the brand palette. The branded Word report and letterhead templates are in the zip if a formatted `.docx`/PDF issue is wanted.

## What was and was not verified

- **Verified:** `openapi.yaml`, `alarm-rules.yaml`, `streams.json` and the mapping CSV parse; all OpenAPI `$ref`s resolve.
- **NOT executed:** the SQL migrations and `tests/sql/iot_schema_tests.sql` (no PostgreSQL/TimescaleDB in this session), the Prisma schema (`prisma validate` not run), and every service-level test. Expect small syntax/behaviour fixes on first run against a staging database; the test file is written to find them.
- I did not see any MineOS code. Nothing here claims to match existing tables or APIs.

## Assumptions (stated because the spec or the zip is silent)

| ID | Assumption |
|---|---|
| A1 | Existing MineOS modules (`fin`, `ims`, `maint`, `mine`, `hr`, `quality`) exist as named in the spec. I could not see their schemas or APIs, so event/command payloads and posting rule keys here are **proposals** for their owners to confirm. |
| A2 | Field names follow `module.entity.field`. Rename to the real MineOS field dictionary before commissioning; only the registry/CSV change. |
| A3 | `site_id`, `company_id`, `area_id` come from an existing master; FKs to those masters are not declared because their table names are unknown. Add them in the integration step. |
| A4 | Thresholds live in `iot.thresholds` until the Control Centre settings store is confirmed; then replace with an adapter view. Maker-checker semantics are kept either way. Starting values other than days-of-cover (7/15) are my proposals and seeded as pending. |
| A5 | `iot.alarms.type` allows the spec's `threshold` and `silent_device` plus `stuck_sensor`, `anomaly`, `missing_entry`, `days_of_cover`, `calibration_due`, because the spec requires those alarms but names only two types. `tag_id` is nullable for field/item-scoped alarms. |
| A6 | Draft work requests are queued in `iot.ai_draft_workrequests`; the maintenance module converts them into `maint.workrequest` in `draft` status. The AI never writes `maint.*` directly. |
| A7 | PostgreSQL 15+, TimescaleDB 2.11+ (hierarchical continuous aggregates, DML on compressed chunks). One-day chunks. EDGE stream retention 14 days/20 GB, CLOUD 30 days, gateway store-and-forward buffer, MQTT rate limits: all placeholders to size per site. |
| A8 | RLS is not applied to the compressed hypertable; readings are exposed via security-barrier views. The database enforces **site**; area/shift/device of the rights chain are enforced in the API guard and need their own tests. |
| A9 | `ctl.alertroutes` resolves a `route_key` to recipients and channels (app, SMS, WhatsApp, email). Its real interface is unknown; the alert queue is the contract. |
| A10 | Shift calendar and staffing data are available from MineOS for missing-entry rules. |
| A11 | MineOS has a central audit trail that can consume the `ai.*`, `ctl.*`, `iot.field.*` events. `iot.ai_outputs` is the local, complete record. |
| A12 | The rights matrix is reachable from the API (Keycloak claims + MineOS tables). |
| A13 | Cloud provider, regions, hostnames and backup tooling are not specified; the cloud-switch design is generic (warm standby in a second region). |
| A14 | Document code `GAR-IT-001` assumes department code IT and next free number; document control should confirm. Owner names are unknown (see OWNERS.md). |
| A15 | The "GAR Technology Standard" itself is **not in the zip**: the zip is the brand package (logos, templates, signage). It references "Brand Guidelines" and "Brand Applications Standard" documents that were not included. I applied the brand material only; where a technology-standard rule exists that I did not see, it overrides this draft. |
| A16 | Daily aggregates and the gap report use UTC days. Site-local shift/day reporting should come from the hourly aggregate plus the shift calendar. |

## Open items for decision

| ID | Question | Owner |
|---|---|---|
| O1 | Confirm event/command contracts and posting rule keys for flows F1 to F9 | Finance, IMS, Mine, Maint, HR, Quality owners |
| O2 | Posting at the edge (offline-capable, my recommendation) or cloud only | Finance owner + module owner |
| O3 | Plain JSON payloads (as drafted) or Sparkplug B for gateway vendors | IoT engineer |
| O4 | Acceptance targets for AI backtests (precision/recall, forecast error) | Data/AI lead |
| O5 | Fleet telematics normally reports via the vendor cloud, which conflicts with "devices talk only to the edge". Needs an on-site base station or a gateway pull through a controlled path | IoT engineer + security lead |
