# MineOS IoT and AI layer (modules of MineOS)

> **Rev 01** adds the master prompt (MineOS IoT + AI spine integration). See "Rev 01: alignment with the master prompt" below for what changed, what conflicts, and what is still open.

**GAR-IT-001 Rev 01 (DRAFT)** · Golden African Resources · MineOS and MineVue by Infinite Pixel · 2 December 2026

Sensors and phones talk only to the **site edge server**. Path: devices → IoT gateway (Modbus, OPC UA, RS-232/IP) → MQTT broker → edge services → NATS JetStream → cloud reporting store → MineVue. Edge-first, offline-first, no inbound ports, every write idempotent. See [architecture.svg](architecture.svg).

## Index

| Deliverable | File |
|---|---|
| Schema and migrations (schema `iot`, TimescaleDB) | [db/migrations/](db/migrations) (4 migrations + dev rollbacks; migration 4 = spine alignment) · [db/seed/default_thresholds_PENDING_APPROVAL.sql](db/seed/default_thresholds_PENDING_APPROVAL.sql) · [db/prisma/schema.prisma](db/prisma/schema.prisma) |
| MQTT topic map | [mqtt/topic-map.md](mqtt/topic-map.md) |
| Tag-to-field mapping | [mapping/tag-to-field-mapping.csv](mapping/tag-to-field-mapping.csv) · [mapping/README.md](mapping/README.md) |
| Alarm rules | [alarms/alarm-rules.yaml](alarms/alarm-rules.yaml) |
| NATS subjects and streams | [nats/subjects.md](nats/subjects.md) · [nats/streams.json](nats/streams.json) |
| API spec (OpenAPI 3.1, `/api/v1`) | [api/openapi.yaml](api/openapi.yaml) |
| ERP flows and posting | [erp/erp-flows-and-posting.md](erp/erp-flows-and-posting.md) |
| AI layer | [ai/ai-layer-spec.md](ai/ai-layer-spec.md) |
| Security, rights, cloud switch | [security/security-and-rights.md](security/security-and-rights.md) |
| Tests (offline/sync, security, data, AI, ERP) | [tests/test-plan.md](tests/test-plan.md) · [tests/sql/iot_schema_tests.sql](tests/sql/iot_schema_tests.sql) · [tests/api/](tests/api/README.md) (59 API tests) · [tests/mq/](tests/mq/README.md) (50 MQTT and NATS tests) |
| Runbook | [runbook/runbook.md](runbook/runbook.md) |
| Owner | [OWNERS.md](OWNERS.md) |
| Maintenance and fuel links (Rev 01) | [erp/maintenance-fuel-links.md](erp/maintenance-fuel-links.md) |
| Go-live gate (Rev 01) | [GO-LIVE-GATE.md](GO-LIVE-GATE.md) |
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
- **Executed locally (2 Dec 2026):** all 4 migrations apply cleanly on PostgreSQL 16.15 + TimescaleDB 2.32.1 (Ubuntu WSL, no Docker) and `tests/sql/iot_schema_tests.sql` passes all 54 checks (constraints, append-only triggers, RLS fail-closed, AI role limits, gap report, cutover gate, overrides, policies). Re-run with `tests/sql/local/run_local.sh`. One bug found and fixed on the way: `iot.fn_gap_report` excluded entries made at the instant of its own call.
- **API tests (2 Dec 2026):** 59 service-level tests in `tests/api` pass against a mock generated from the OpenAPI spec and fail when the mock is broken on purpose (cutover gate, de-duplication, maker-checker). They are written to run unchanged against the real service via `BASE_URL`; the real service does not exist yet. One spec fix came out of it: `rag` may be null (no approved limit), and `grey` in daily reports.
- **MQTT and NATS (2 Dec 2026):** 50 tests in `tests/mq` pass against real Mosquitto 2.0.18 (mTLS, ACL, Last Will, retained, dead-letter) and nats-server 2.10.22 (edge and cloud hub over an outbound leaf node: link cut, edge restart, de-duplication, poison message). They found three real defects in this pack (dead-letter subject with no stream, Rev 01 subjects missing from the EDGE stream, Mosquitto `per_listener_settings` dropping QoS 1 for offline consumers); all fixed.
- **NOT executed:** staging DB, the Prisma schema (`prisma validate` not run), a real API service, the real ingest/worker services, EMQX, a 3-node NATS cluster, load tests, security scans and pen test. The SQL tests do not yet cover aggregates content, the positive cutover path, or the 7-day compression/back-fill behaviour (A7).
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

## Rev 01: alignment with the master prompt

Phasing: Phases 0 to 3 (foundation, gate-to-lab, operations, market and money) come first; Phase 4 Sensors (months 6 to 18, in waves P1, P2, P3 incl. drones and weather); Phase 5 Scale (months 12 to 18, analytics and AI assistants). This pack covers the IoT and AI modules for Phases 4 and 5 and the manual-first fields they depend on.

| Master prompt item | What changed in Rev 01 |
|---|---|
| Standard columns on every table, UUIDv7, rowversion, outbox per schema, `reversal_of_id` | migration 4 (UUIDv7 function and defaults, standard columns, rowversion trigger); `reverses_id` renamed `reversal_of_id` everywhere; `iot.readings` deliberately excluded (hypertable with fixed columns, A17) |
| `source` includes `import` | added to registry, field source, field entries, API |
| Retention: alarms and audit 8 years | no delete path on `iot.alarms` and `iot.ai_outputs` (triggers); no purge job; journals (10 years) are outside this layer |
| Cutover only after 4 weeks within tolerance | `iot.fn_cutover_ready` + trigger on parallel-run close; API returns 409 |
| Overrides need named supervisor, reason, photo | `iot.overrides` (append-only) + endpoint |
| Rights chain adds registered device and geofence; HR drives rights | security doc; entry_device_id/geo columns |
| More devices and flows | CCTV (P1), drones and weather (P3), LME price feed, bank feeds, maintenance and fuel links, gate document block |
| Missing-entry example (ball mill, 2 hours) | alarm rule + pending seed value (setting, not code) |
| Security and operations | IEC 62443 zoning, WPA3-Enterprise, 90-day rotation, Prometheus/Grafana, 30 s checks, correlation ID, immutable backup copy, monthly restore, quarterly drill |
| Languages | `Accept-Language` fr/en/sw in the API; message keys, not text, in alarms and reports |
| Go-live gate | [GO-LIVE-GATE.md](GO-LIVE-GATE.md) |

### Where the master prompt conflicts with what I built (decisions needed)

| ID | Conflict | My handling |
|---|---|---|
| C1 | The prompt says no module reads another module's tables and thresholds are Control Centre settings. My `iot.thresholds` is an iot-owned table. | Treat `iot.thresholds` as the **edge-local read model** of Control Centre settings; target state is that Control Centre owns maker-checker and publishes `ctl.threshold.approved`. Until it exists, iot keeps its own maker-checker (A4). The API `/iot/thresholds` would then be removed. |
| C2 | "One writer per record type." | Writers: `iot.readings`, `iot.alarms` (rule-raised) = edge ingest/alarm engine; `iot.alarms` (ai) and `ai_*` = AI; `iot.field_entries` = API (manual) or edge services (device/calculated/import); `iot.thresholds`/`field_source`/`parallel_runs` = API. `iot.alarms` has two writers (rule and AI), distinguished by `raised_by`; I kept it because the spec says AI writes to `iot.alarms`. To be confirmed. |
| C3 | MineVue and reports read only `rpt`. | My `iot.v_*` views are edge-side. The cloud `rpt` schema is populated by the report-loader; MineVue reads `rpt` only. The `rpt` table layout is not defined here (KPI dictionary not seen). |
| C4 | Source stays in the Infinite Pixel private GitHub organisation. | **Decision (2 Dec 2026): the repositories live in the private organisation `Golden-sarl`** (`Golden-sarl/MineOS-IoT-AI`, `Golden-sarl/GoldenAfrica-V8`), chosen by the owner. This differs from the master prompt's Infinite Pixel organisation; if Infinite Pixel must hold the source, transfer later. |
| C5 | The Technology Standard wins over the prompt. | Not in the zip received (A15); where it differs from this pack, it wins. |

### Additional assumptions (Rev 01)

| ID | Assumption |
|---|---|
| A17 | Standard columns apply to all `iot` business tables except `iot.readings` (hypertable per spec), outbox, idempotency and sync tables. Append-only tables leave `updated_*` and `approved_*` empty. `docno` and `business_date` are filled by the owning flow; numbering series are not defined here. |
| A18 | UUIDv7 uses a portable SQL function; PostgreSQL 18's native `uuidv7()` can replace it. |
| A19 | Asset-document status for the gate comes from an event-fed local cache; its owning module and event payload are unknown. |
| A20 | KPI definitions (availability, MTBF, backlog) live in the KPI dictionary, which I have not seen. |

Open item **O6**: IEC 62443 zone/conduit diagram and target security levels, with the OT engineer.
