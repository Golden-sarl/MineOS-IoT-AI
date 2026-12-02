# MQTT topic map — site edge broker

Doc: GAR-IT-001 Rev 01 (DRAFT) · Part of MineOS IoT layer

Broker: EMQX (preferred, ACL + rule engine) or Mosquitto (acceptable for one small site). One broker **per site**, on the site edge server, listening only on the OT/edge VLAN. It has **no route to the internet**. Nothing is bridged to the cloud over MQTT: the cloud receives data over NATS (outbound-only leaf connection from the edge, see `nats/`).

## 1. Topic grammar

```
mineos/v1/{company}/{site}/{area}/{device}/{kind}[/{tag}]
```

| Segment | Rule |
|---|---|
| `company`, `site`, `area` | master codes, lower-case `[a-z0-9-]`, no spaces |
| `device` | `iot.devices.code` (one master code per thing) |
| `tag` | `iot.tags.code` suffix (optional for single-value devices) |
| `kind` | `telemetry`, `event`, `status`, `cmd`, `cfg`, `ack` |

No wildcards in publisher topics. No PII or secrets in topics. Topic depth is fixed at 6–7 so ACL patterns stay simple.

## 2. Kinds

| kind | Direction | QoS | Retained | Payload | Used for |
|---|---|---|---|---|---|
| `telemetry` | device/gateway → broker | 1 | no | one reading or a batch | continuous values (level, flow, pH, kW) |
| `event` | device/gateway → broker | 1 | no | one business event | weighbridge ticket, RFID read, gate pass, ANPR plate, dispense |
| `status` | device/gateway → broker | 1 | **yes** | `online`/`offline` + info | birth message; **Last Will** = `offline` |
| `cmd` | edge service → gateway | 1 | no | command | boom open, setpoint **only if signed off per device** (default: no `cmd` ACL at all) |
| `ack` | gateway → edge service | 1 | no | command result | reply to `cmd` |
| `cfg` | edge service → gateway | 1 | **yes** | tag list, scaling, poll interval | gateway configuration pushed from `iot.tags` |

## 3. Payloads (JSON, UTF-8, v1)

Telemetry (batch allowed, max 500 points):
```json
{
  "v": 1,
  "msg_id": "01J9ZP6T9W4E8K0X3N2R5Q7H1A",
  "points": [
    {"tag": "dsl-t01-level", "ts": "2026-12-02T06:15:00.000Z", "value": 18432.5, "q": 0}
  ]
}
```
Event:
```json
{
  "v": 1,
  "msg_id": "01J9ZP7B6Q1F4M9S2D8V0C3Y5K",
  "event": "weighbridge.ticket.captured",
  "ts": "2026-12-02T06:17:41.120Z",
  "data": {"ticket_no": "WB1-000123", "gross_kg": 41250, "tare_kg": 15310, "plate": "ABC123", "rfid": "E2801160..."}
}
```
Status:
```json
{"v": 1, "state": "online", "fw": "1.4.2", "since": "2026-12-02T05:00:00Z"}
```

Rules:
- `ts` is the **device event time** (UTC, ms). The gateway stamps it if the device cannot. `ingested_at` is set by the database.
- `q` follows `iot.readings.quality`: 0 good, 1 uncertain, 2 bad.
- `msg_id` is a ULID generated at the gateway **once** and reused on every retry. It becomes the idempotency key downstream (`Nats-Msg-Id`, `iot.field_entries.idempotency_key`).
- Unknown `v`, unknown `tag`, or a malformed payload goes to the dead-letter topic below, never silently dropped.

Alternative considered: Sparkplug B. Rejected as default (extra tooling, protobuf) but the namespace above can be mapped 1:1 if a site's gateway vendor only speaks Sparkplug. This is a decision for the IoT owner (open item O3 in README).

## 4. System topics

| Topic | Purpose |
|---|---|
| `mineos/v1/_dlq/{site}/{reason}` | rejected messages (schema, unknown tag, ACL replay). Edge service subscribes; alarms if rate > 0 for 10 min |
| `mineos/v1/_sys/{site}/ingest/lag` | published by the ingest service, seconds of backlog |

## 5. Topic → tag → table

| Topic pattern | Edge service | Writes |
|---|---|---|
| `…/telemetry` | ingest-telemetry | `iot.readings` (ON CONFLICT DO NOTHING), then `iot.field_entries` for tags with `maps_to_field` whose source is `device` |
| `…/event` | ingest-events | domain module event via outbox (e.g. `weighbridge.ticket.completed`) |
| `…/status` | device-health | device online/offline state; feeds the silent-device rule |

## 6. ACL (deny by default)

| Principal (MQTT client id = device/gateway code) | Publish | Subscribe |
|---|---|---|
| `gw-{site}-{n}` (IoT gateway) | `mineos/v1/{company}/{site}/+/+/{telemetry,event,status,ack}/#` | `mineos/v1/{company}/{site}/+/+/{cmd,cfg}/#` |
| `mqtt-native device` | only its own `…/{device}/{telemetry,event,status}` | only its own `…/{device}/cfg` |
| `edge-ingest` | `…/cfg/#`, `mineos/v1/_sys/#`, `mineos/v1/_dlq/#` | `mineos/v1/{company}/{site}/#`, `mineos/v1/_dlq/#` |
| `edge-alarm-engine` | none | `…/telemetry/#`, `…/status/#` |
| everything else | none | none |

Controls: mTLS (device certs from the site CA, rotated by the vault job), TLS 1.2+ on 8883 only, port 1883 closed, EMQX/Mosquitto `allow_anonymous false`, per-client rate limit (default proposal 20 msg/s, tune per device type), max payload 256 KB, `clientid == certificate CN` enforced.

## 7. Network position (see `architecture.svg`)

- OT devices (PLCs, indicators, meters) are reachable **only by the IoT gateway**. They have no default gateway and no DNS.
- The broker is on the edge VLAN; the gateway has one leg in OT and one in edge (no routing between them).
- Phones and tablets talk to the **edge REST API** (`/api/v1`) on the site LAN/Wi-Fi, never to the broker and never to the cloud directly.
- The edge server makes **outbound-only** connections to the cloud (NATS leaf, HTTPS to the vault). No inbound port is open on the site firewall.

## 8. Broker findings from the tests (Mosquitto 2.0.18, tested 2 Dec 2026)

- **Use `per_listener_settings false` (global ACL).** With `per_listener_settings true`, QoS 1 messages for an **offline persistent session** were silently not queued, so an ingest restart would lose telemetry. With a global ACL the same messages are queued and delivered on reconnect. Tests: `tests/mq/specs/11_mqtt_semantics.test.js`.
- **Denied subscriptions are not refused.** Mosquitto accepts the SUBSCRIBE and applies the read ACL when delivering; EMQX refuses the SUBSCRIBE. The tests therefore check that nothing is delivered, which holds for both.
- **Denied publishes** get MQTT 5 reason code 135 (not authorised) on QoS 1; with MQTT 3.1.1 they are dropped silently, so use MQTT 5 for devices where the firmware allows.
- **Client id is not bound to the certificate** by Mosquitto. Access follows the certificate name (`%u`), so spoofing a client id gives nothing, but the control "client id equals certificate CN" is only real on EMQX (`peer_cert_as_clientid`).
- **No per-client rate limit** in Mosquitto (the 20 msg/s proposal needs EMQX or a gateway-side limit).
- `edge-ingest` also needs to **publish** `mineos/v1/_dlq/#` (it rejects the messages); added to the ACL table above.
