# Owner and responsibilities

Doc: GAR-IT-001 Rev 01 (DRAFT)

**Names are not known to me and are not invented.** Fill the "Name" column; the roles are the proposal. Until a person is named, the accountable owner for this module is the **MineOS product owner** (A14), who must assign the rest.

| Role | Name | Responsible for |
|---|---|---|
| Module owner (accountable) | _to be named_ | scope, priorities (P1 to P3), sign-off of cutovers, this document |
| IoT / OT engineer | _to be named_ | gateway, protocols, device commissioning, calibration, MQTT ACLs, OT network separation |
| Platform engineer (edge/cloud) | _to be named_ | edge servers, NATS, Postgres/Timescale, vault, backups, cloud switch drills |
| Backend lead (NestJS) | _to be named_ | API, schema migrations, alarm engine, outbox, tests |
| Data / AI lead | _to be named_ | AI layer, model backtests, review loop, kill switches |
| Finance module owner | _to be named_ | `fin.postingrules` for F1 to F9, balanced-journal tests |
| IMS / Maintenance / Mine / HR / Quality owners | _to be named_ | their event contracts and consumption of events |
| Site supervisor and area head (per site) | _to be named_ | alarm response, manual fallback, gap-report review, parallel-run decisions |
| Security lead | _to be named_ | rights chain tests, secrets, pen test, drills |
| Control Centre administrator (checker) | _to be named_ | approves thresholds and source switches (never the same person as the maker) |

Review cadence (proposal): this document and the runbook quarterly, and after every cloud-switch drill or incident.
