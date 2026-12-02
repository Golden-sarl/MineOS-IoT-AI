# NATS JetStream — subjects, streams, consumers

Doc: GAR-IT-001 Rev 01 (DRAFT)

## 1. Naming

`domain.entity.action`, three lower-case tokens, past tense action (`recorded`, `raised`). The same string is stored in `iot.outbox.subject`, whose CHECK enforces the shape. Site and company are **headers and payload fields, not subject tokens**, so the three-token rule holds. Each site has its own NATS account/leaf, which gives site isolation without changing subjects.

Headers on every message:

| Header | Meaning |
|---|---|
| `Nats-Msg-Id` | idempotency key (the gateway ULID or the API `Idempotency-Key`) |
| `Mineos-Site` / `Mineos-Company` | master codes |
| `Mineos-Event-Ts` | event time (UTC) |
| `Mineos-Schema` | schema id and version, e.g. `iot.reading.recorded/1` |

## 2. Topology

```
site edge:  EDGE stream (file storage, replicas 1)  --- NATS leaf node, OUTBOUND only --->  cloud: CLOUD stream (replicas 3)
                                                                                           └─ consumers: reporting-store loader, MineVue feed,
                                                                                              AI services, posting-engine bridge
```
- Edge services publish to the edge stream from the **outbox** (transactional outbox: the row and the outbox record commit together; a relay marks `published_at`).
- The cloud stream **sources** the edge stream. When the WAN is down the edge keeps accepting and the stream buffers on disk; on reconnect it drains in order.
- **Dedupe is two-layer.** JetStream's duplicate window is finite (default 2 min; we set 24 h), but an outage may last days. Therefore the cloud consumers dedupe again in the database (`ON CONFLICT DO NOTHING` on `(tag_id, ts)` and `(site_id, idempotency_key)`). The database is the authority, the stream window is an optimisation.

## 3. Subject catalogue

| Subject | Publisher | Meaning | Key payload fields |
|---|---|---|---|
| `iot.reading.recorded` | edge ingest | batch of readings stored | tag, points[ts,value,q] |
| `iot.device.registered` | API | device created | device code, type, site |
| `iot.device.silenced` | alarm engine | silent-device alarm raised | device, tag, last_seen |
| `iot.device.recovered` | alarm engine | silent alarm cleared | device, tag |
| `iot.alarm.raised` | alarm engine / AI | any alarm raised | alarm id, type, severity, rule_key |
| `iot.alarm.cleared` | alarm engine / user | alarm cleared | alarm id |
| `iot.alarm.acknowledged` | API | user acknowledged | alarm id, user |
| `iot.field.sourceswitched` | API | field_source approved | site, field, from, to, effective_from |
| `iot.parallelrun.opened` / `iot.parallelrun.closed` | API | parallel run lifecycle | run id, decision |
| `weighbridge.ticket.captured` | edge ingest | gross/tare/plate captured | ticket no, weights, plate |
| `weighbridge.ticket.completed` | edge ingest | net weight final | ticket no, net_kg, direction |
| `security.gate.passed` | edge ingest | gate/RFID pass | gate, rfid, ts |
| `ims.movement.requested` | edge services | request to post a stock movement (goods receipt / issue / fuel issue) | movement type, item, qty, uom, work order, cost centre |
| `mine.production.reported` | edge services | shift production roll-up | shift, tonnes, cycles |
| `maint.meter.read` | edge services | meter reading for `maint.meters` | asset, meter, value |
| `hr.attendance.captured` | edge services | daily attendance roll-up | person, date, in/out |
| `lims.sample.resulted` | edge services | sample result | sample id, analytes |
| `fin.journal.posted` | **posting engine** (MineOS, not this layer) | balanced journal created from a request | journal id, source event id |
| `fin.posting.rejected` | posting engine | request could not post | reason |
| `ctl.threshold.approved` | Control Centre | maker-checker approved | threshold id, rule_key, effective_from |
| `ctl.alertroute.requested` | alert dispatcher | request to notify | route_key, severity, alarm id |
| `market.price.published` | import service | LME `price.daily` published (import) | metal, price, currency, date |
| `treasury.statement.received` | import service | bank statement loaded | bank account, date, lines |
| `maint.checklist.failed` | mobile/edge | failed checklist point | asset, point, photo |
| `maint.workorder.created` / `maint.workorder.closed` | maint module | work order lifecycle | asset, type |
| `maint.downtime.opened` / `maint.downtime.closed` | maint module | downtime lifecycle | asset, work order |
| `ims.tank.reconciled` | edge services | daily tank reconciliation result | tank, loss_l |
| `asset.document.expired` | owning module | asset document expired or renewed | asset, document, valid_to |
| `security.gate.denied` | edge gate service | vehicle blocked (expired documents, unknown RFID) | gate, asset, reason |
| `iot.override.recorded` | API | override with supervisor, reason, photo | subject, supervisor |
| `dlq.message.failed` | any consumer | a message failed `max_deliver` times (original headers kept, error added) | original subject, error |
| `ai.forecast.generated` | AI | days-of-cover forecast stored | item, days, confidence |
| `ai.anomaly.detected` | AI | anomaly stored and alarm raised | rule_key, ai_output_id |
| `ai.workrequest.drafted` | AI | draft work request queued | asset, reason, ai_output_id |
| `ai.report.generated` | AI | daily production/mining report stored | report date, ai_output_id |
| `ai.output.reviewed` | API | human review recorded | ai_output_id, decision, user |

`fin.*` and `ims.*` subjects name MineOS modules that already exist per the spec. Their exact payload contracts are **not visible to this layer** (Assumption A1); the schemas here are proposals the module owners must confirm.

## 4. Streams and consumers

See `streams.json`. Summary:

| Stream | Where | Subjects | Retention | Storage | Replicas |
|---|---|---|---|---|---|
| `EDGE` | each site | `iot.>`, `weighbridge.>`, `security.>`, `ims.>`, `mine.>`, `maint.>`, `hr.>`, `lims.>`, `ai.>`, `ctl.>`, `fin.>`, `market.>`, `treasury.>`, `asset.>`, `dlq.>` | limits: 14 days or 20 GB (assumed; must exceed longest tolerated WAN outage) | file | 1 |
| `CLOUD` | cloud | same, sourced from every `EDGE` | limits: 30 days (permanent history lives in the reporting store, not the stream) | file | 3 |

Consumers (durable, pull, explicit ack, `max_deliver` 10 with backoff, DLQ subject `dlq.message.failed`):

| Consumer | Stream | Filter | Action |
|---|---|---|---|
| `report-loader` | CLOUD | `iot.>`, `weighbridge.>`, `ims.>`, `mine.>`, `maint.>`, `lims.>`, `hr.>` | upserts into the cloud reporting store, then MineVue reads it |
| `posting-bridge` | EDGE or CLOUD (per posting mode, open item O2) | `*.*.requested`, `weighbridge.ticket.completed` | hands to the posting engine with the same idempotency key |
| `ai-forecast` / `ai-anomaly` / `ai-pdm` / `ai-report` | CLOUD | `iot.reading.recorded`, `iot.alarm.*` and ERP stock events | AI services (read-only, section 5 of ai spec) |
| `alert-dispatcher` | EDGE | `iot.alarm.raised`, `ctl.alertroute.requested` | calls `ctl.alertroutes` |

## 5. Ordering and failure rules

- Order is guaranteed per subject per stream only. Consumers must not assume cross-subject order; they key on event time and idempotency key.
- A consumer failure never blocks the edge: the edge database commits first, the outbox relays later.
- Poison messages go to `dlq.message.failed` with the original headers and error, never dropped.
- Replays are safe by construction: all writes are idempotent. A replay drill is part of the test plan (tests T-OFF-04).

## 6. Findings from the tests (nats-server 2.10.22, tested 2 Dec 2026)

- The dead-letter subject `dlq.message.failed` had **no stream** in the first draft (publishing returned 503, i.e. the failed message would have been lost). `dlq.>` is now part of the EDGE stream. Test: `tests/mq/specs/21_nats_consumers.test.js`.
- Rev 01 subjects `market.*`, `treasury.*` and `asset.*` were missing from the EDGE stream; fixed, and a test now compares the catalogue with `streams.json`.
- Link cut (cloud away, 200 events at the edge, cloud back) and an edge restart: no loss, no duplicates, same order (`20_nats_edge_cloud.test.js`).
- The JetStream duplicate window is finite: after it, the same `Nats-Msg-Id` is stored again, so the consumer-side idempotency key is required (second layer), as written above.
- A single-node test cannot prove `replicas: 3` for the cloud stream; that needs a three-node cluster.
- A consumer filter outside the stream subjects is **not** refused by the server; the coverage check lives in the tests, not in NATS.
