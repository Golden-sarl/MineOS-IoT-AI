# Runbook — MineOS IoT and AI layer

Doc: GAR-IT-001 Rev 01 (DRAFT) · Owner: see `OWNERS.md` · Targets from the spec: cloud switch ≤ 30 min, RPO ≤ 5 min.
Commands are shown as intent plus the check to run; exact hostnames, paths and tooling are site-specific and were not available to me (A13). Replace `<…>` before use.

## 1. Daily health check (edge, 5 minutes)

| Check | Healthy | Where |
|---|---|---|
| Broker up, clients connected | all gateways `status = online` | broker dashboard, `…/status` retained topics |
| Ingest lag | `mineos/v1/_sys/{site}/ingest/lag` under the lag setting | edge metrics |
| Outbox backlog | `GET /api/v1/sync/outbox`: `unpublished` near 0, `cloudLagS` under 180 s | API |
| Open alarms | review reds first; silent devices and missing entries have an owner | MineVue / `GET /iot/alarms` |
| DLQ | `mineos/v1/_dlq/*` and `dlq.message.failed` empty | broker / NATS |
| Disk | edge disk under 70 % (streams + Timescale) | host monitor |
| Calibration | nothing red under `device.calibration_due` | alarms |

## 2. A device goes silent

1. Alarm `device.silent` reaches the supervisor, then the area head after `alert.escalate_after` with no acknowledgement (via `ctl.alertroutes`).
2. Supervisor acknowledges, checks power/cable/gateway at the device. Check the retained `status` topic: `offline` from Last Will means the gateway or device link dropped; no status change means the gateway itself may be fine and the device not answering.
3. If the device cannot be recovered within the shift, the open `silent_device` alarm **unlocks manual fallback entry** for the mapped field. Enter readings manually; they are marked `source = manual`.
4. On recovery the alarm clears itself; backfill arrives by timestamp. Never edit device values; if a manual value and a late device value disagree, post a reversal of the manual entry and keep the device value.
5. Repeated silence on the same device: raise a work request.

## 3. MQTT broker down

1. Gateways buffer locally (gateway config: store-and-forward on; buffer size per site, assumption). Edge services stop receiving; alarm `device.silent` will fire only after the multiple setting, so first announce the broker fault.
2. Restart the broker service; confirm TLS listener 8883 only. Confirm gateways reconnect and flush buffers; watch `ingest/lag` fall.
3. If the broker host is lost: bring up the spare from config + vault certs; point gateways by DNS name, not IP.

## 4. NATS or WAN down (offline mode)

1. Nothing stops on site: phones, API, alarms and posting at the edge continue.
2. Watch edge disk: the `EDGE` stream limit (14 days / 20 GB, assumption) must exceed the outage. If the outage will exceed it, extend storage or reduce publishing of high-rate telemetry (aggregate at edge) rather than dropping data.
3. After restore, confirm drain: `cloudLagS` falls; compare row counts edge vs cloud for the outage window; run the post-sync refresh of `readings_1h/1d` for the back-filled range (never beyond the 2-year raw window).
4. If back-fill reached compressed chunks, confirm inserts succeeded (A7); otherwise decompress the affected chunks, load, recompress.

## 5. Edge server failure

1. Declare to supervisors: manual entries via paper/phone-offline form until restored.
2. Bring up the spare edge server from config repository; secrets are pulled from the vault with the host identity. No secret is carried by hand.
3. Restore the Timescale database from the latest local backup + WAL, or if the disk survived, mount it. Local streams are file-backed and survive reboot.
4. Outbox rows with `published_at IS NULL` republish; idempotency makes this safe. Reconcile with cloud (section 4.3).
5. Review edge outage window for missing-entry alarms to confirm paper entries were keyed in.

## 6. Cloud switch (target ≤ 30 min, RPO ≤ 5 min)

| Step | Action | Evidence |
|---|---|---|
| 0 | Incident commander declares; start the clock; freeze change | timestamp |
| 1 | Confirm primary region is unrecoverable within the target; check replication lag on the standby (must be under 5 min) | lag value |
| 2 | Promote the standby Postgres/Timescale in region B | promote log |
| 3 | Re-point NATS: start CLOUD stream in region B sourcing from the site EDGE streams (edge leaves redial the new hub; credentials from vault) | stream info |
| 4 | Start reporting-store loader, AI services, MineVue (pre-deployed at zero scale) and Keycloak replica; switch DNS/traffic | health checks green |
| 5 | Verify: latest event time per site within 5 min of failure time; sample reconciliation of a weighbridge ticket and a journal | reconciliation sheet |
| 6 | Announce service restored; stop the clock; log RTO/RPO achieved | drill record |

Edge sites keep operating during all steps (edge-first). Anything published during the switch is replayed from edge streams; duplicates are removed by idempotency.
Drill quarterly, timed; a drill that misses 30 min or 5 min is a defect with an owner and a date.

## 7. Commissioning a sensor and the 4 to 8 week parallel run

1. Register device and tags (`POST /iot/devices`, `/tags`), set `maps_to_field`, calibrate, record `calibration_due`.
2. Open a parallel run (28 to 56 days). Manual entry continues as the book of record; device values arrive as shadow rows.
3. Weekly: `GET /iot/parallel-runs/{id}/gap-report`; review days outside tolerance with the area supervisor; fix scaling/zero/calibration; record causes.
4. At the end, close with a decision: `cutover` (then submit and approve a `field_source` switch, two different people), `extend` (new run) or `abandon`.
5. After cutover, confirm that reports and posting totals for the first week match the manual-era method (T-DAT-08).

## 8. Change control and access

- Threshold or source changes: propose (maker) then approve (checker). Never change values directly in the database.
- Remote vendor/support access: outbound-initiated, time-boxed session approved by the IoT owner, logged; no standing inbound access.
- Secrets rotation: scheduled in the vault; manual rotation after any suspected exposure. After rotation confirm gateways, NATS leaf, DB logins reconnect.

## 9. Database operations

- Migrations are forward-only in production. A bad migration is fixed by a new migration. `rollback.sql` exists for dev/staging.
- Do not run `refresh_continuous_aggregate` over any range older than the raw retention (2 years): it would erase permanent history.
- Compression after 7 days and retention at 2 years are policy jobs; if a job fails, alarm and fix; do not drop chunks by hand.
- Backups: WAL archiving to the second region, restore test monthly (A13).

## 10. AI operations

- Each AI kind has an enable switch per site (setting, maker-checker). First go-live in shadow mode.
- Weekly review of accepted/rejected rates; a noisy rule is switched off by setting, then retuned.
- If the AI service is down nothing else is affected: silent-device, threshold and missing-entry alarms run in the deterministic alarm engine.
- Assistant misuse report (data it should not show): treat as a security incident; check the caller's rights first (the assistant cannot exceed them), then the tool layer.

## 11. Rev 01 additions

- **Monthly restore test** (from the nightly full + WAL and from the immutable copy): restore to an isolated host, run the schema checks and row counts, record time and result. A failed restore is an incident.
- **Quarterly cloud-switch drill** (section 6), timed against RTO 30 min and RPO 5 min.
- **Secret rotation every 90 days** from the vault; after rotation confirm gateways, NATS leaf, database logins and MQTT device certificates reconnect; overdue rotation raises an alarm.
- **Link-cut test** before each go-live: cut the site WAN for a set period under load, restore, prove no duplicates and no loss (tests T-OFF-01 to T-OFF-04, T-OFF-12).
- **Dashboards and health**: Prometheus + Grafana; 30-second health checks on broker, ingest, alarm engine, API, outbox relay, NATS leaf; alerts through `ctl.alertroutes`. Trace any problem by the correlation ID in logs and events.
- **Overrides**: review `iot.overrides` weekly with the area heads; repeated overrides on one device or by one supervisor are an alarm condition.
- **Reporting freshness**: `rpt` age over 15 minutes (operations) raises an alarm; check the report-loader consumer first.
