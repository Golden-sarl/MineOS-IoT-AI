# Security, rights and resilience

Doc: GAR-IT-001 Rev 01 (DRAFT)

## 1. Zones and flows

```
OT zone (PLCs, indicators, meters, cameras)   -- only the IoT gateway can reach these; no internet, no DNS, no default route
   │  Modbus / OPC UA / RS-232-IP
IoT gateway (dual-homed, no routing between legs)
   │  MQTT over mTLS 8883
Edge zone: MQTT broker → edge services (ingest, alarm engine, API, AI-edge) → PostgreSQL+Timescale → NATS leaf
   │  OUTBOUND-ONLY: NATS leaf (TLS), HTTPS to vault / Keycloak
Cloud: NATS CLOUD stream → reporting store → MineVue / AI services / vault / Keycloak
Phones / tablets: site Wi-Fi → edge API (/api/v1) only
```
No inbound port is open on any site firewall. Remote support is by an outbound-initiated, time-boxed tunnel approved per session (runbook 8).

## 2. Rights (fail-closed)

Chain evaluated by the API for every request: **profile → module → action → site → area → shift → registered device → geofence**. HR drives rights: no HR record, no access. A mobile write from an unregistered device, or outside the site geofence, is refused. Any link missing, expired, or unresolvable = deny (403, logged). Defaults deny.

| Layer | Mechanism |
|---|---|
| API | NestJS guard resolves the chain from Keycloak claims + MineOS rights matrix (A12), builds the allowed site list, sets `app.site_ids` for the DB transaction |
| Database | Row-level security on site-scoped tables; `iot.fn_allowed_sites()` returns an empty array if the setting is missing, so zero rows. Readings are reachable only through security-barrier views |
| Finer chain (area, shift, device) | enforced in the API guard and query builder. The database enforces site only. This is a known limit (A8); a regression test checks that an area-restricted user cannot read another area's device through any endpoint |
| AI | service role is INSERT-only into 4 tables; assistant calls APIs with the caller's token |
| Alerts | go through `ctl.alertroutes` (app, SMS, WhatsApp, email); no module sends messages directly |

## 3. Secrets and keys

- All secrets (DB logins, NATS credentials, broker certs, API keys for SMS/WhatsApp) live in the vault. Nothing in git, env files, images or migrations. Migrations create NOLOGIN roles only.
- Short-lived credentials where the platform allows (dynamic DB users, leaf credentials rotated). Device certs come from the site CA; rotation job runs from the vault.
- Break-glass access is logged and reviewed.

## 4. Cloud switch within 30 minutes (RPO 5 minutes)

| Item | Design |
|---|---|
| RPO 5 min | edge→cloud NATS lag alarm at 3 min (setting); cloud Postgres has continuous WAL archiving to a second region with `archive_timeout` ≤ 60 s and a streaming replica; the loss window is the WAL ship interval, not the backup interval |
| RTO 30 min | warm standby in the second cloud region (database replica promoted, NATS CLOUD stream restored/sourced from EDGE, reporting store and MineVue stacks pre-deployed at zero scale). Edge keeps working throughout (edge-first) |
| Switch | runbook section 6; drilled quarterly and timed; DNS/traffic change and vault re-pointing are part of the drill |
| Edge failure | edge server pair or cold spare with config in code and secrets from the vault; local disk streams survive reboot. Runbook 5 |
| Ongoing proof | drill results kept as evidence; a drill that exceeds 30 min or 5 min RPO is a defect |

The cloud provider/region is not specified (A13); numbers above are targets from the spec, not measurements.

## 5. Audit

- AI outputs: `iot.ai_outputs`. Settings changes: `iot.thresholds` (maker, checker, times). Source switches: `iot.field_source`. Entries: append-only `iot.field_entries`. Alarms: raised/ack/cleared timestamps and users.
- Each of these also emits a NATS event for the central MineOS audit trail (A11).
- Time sync: edge servers and gateways use NTP from the edge server; readings carry device time and `ingested_at` so clock drift is measurable.

## 6. Threat notes

| Threat | Control |
|---|---|
| Rogue device on the OT network | gateway-only reachability; MAC/port security (site network design); MQTT mTLS and `clientid == CN` |
| Replay / duplicate | `msg_id` / `Idempotency-Key`; `(tag_id, ts)` PK; same-key-different-body = 422 |
| Tampering with posted data | append-only tables with triggers; no DELETE grants; reversal + new entry |
| Insider approving own change | `maker <> checker` CHECK on thresholds and field-source switches |
| AI over-reach | grants + RLS + CHECKs (AI spec section 0); assistant has no write tools |
| Prompt injection via alarm/device text | untrusted-data handling in assistant (AI spec section 5) |
| Supply chain | pinned image digests, SBOM on build, signed artefacts (CI task, owner IoT/DevOps) |

## 7. Rev 01 additions (master prompt, sections 11 and 12)

| Topic | Design |
|---|---|
| Segregation of duties | enforced by the system, not by procedure: maker <> checker CHECKs (thresholds, source switches, parallel-run close, overrides). Same-person approval is refused and logged |
| Overrides | `iot.overrides` (append-only): named supervisor (different from the requester), reason, photo, device, geo. Each override publishes `iot.override.recorded`, queues an alert to management, and is shown in the daily report |
| IEC 62443 zoning | zones: OT devices, IoT gateway (conduit), edge, cloud. OT devices reach only the IoT gateway; conduits are firewalled by allow-list. Zone/conduit diagram and security-level targets to be agreed with the OT engineer (open item O6) |
| Wi-Fi | WPA3-Enterprise for phones and tablets; no shared keys; devices registered to a user and a site |
| Admin access | zero-trust admin network, MFA, outbound encrypted tunnels only; no inbound ports to site servers |
| Secrets | in the vault, **rotated every 90 days** (and on suspected exposure); rotation is a tracked job with an alarm when overdue |
| Observability | Prometheus + Grafana; health check every 30 s per service; correlation ID on every request and event (`X-Correlation-Id`, NATS header `Mineos-Correlation`) |
| Backups | nightly full + continuous WAL; **one immutable copy** (object-lock / WORM); monthly restore test; quarterly cloud-switch drill |
| RTO / RPO | 30 minutes / 5 minutes |
| Pen test | independent penetration test before each major go-live; findings tracked to closure |
| Reporting freshness | MineVue and reports read only `rpt`, refreshed within 15 minutes (operations) or daily (finance); freshness is a monitored metric with an alarm |
| AI-assisted code | allowed; reviewed like any other code; the pull-request author owns it |
