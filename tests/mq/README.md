# MQTT and NATS tests (real brokers)

Doc: GAR-IT-001 Rev 01 (DRAFT)

50 tests that run against **real brokers**, not mocks: Mosquitto 2.0.18 (mTLS, ACL from `mqtt/topic-map.md`) and nats-server 2.10.22 (an edge server and a cloud hub joined by a leaf node that the edge opens outbound). Streams and consumers are created from `nats/streams.json`, so the tests fail if the documents and the server disagree.

## Run

Needs Node 20+ on Windows and an Ubuntu WSL distro with `mosquitto`, `nats-server` and `openssl` (the brokers run in WSL, the tests in Node).

```powershell
cd tests/mq
npm install
npm test               # all 50 (about 90 seconds)
npm run test:mqtt      # specs 10 to 12
npm run test:nats      # specs 20 and 21
```

Test-only ports, so nothing else is touched: MQTT TLS **18883**, NATS edge **14222**, hub **14223**, leaf **17422**. The test PKI (2-day certificates) is generated into `.run/` (git-ignored). Set `WSL_DISTRO` / `WSL_USER` if yours differ from `Ubuntu` / `pawan`.

## What each file proves

| Spec | Real component | Proves (plan IDs) |
|---|---|---|
| `10_mqtt_security` | Mosquitto, mTLS | no anonymous, no plaintext, no rogue CA; device may publish only its own topics, never cmd/cfg; gateway, ingest and alarm-engine matrices; client-id spoofing gives nothing; 256 KB limit (T-SEC-03, T-SEC-04) |
| `11_mqtt_semantics` | Mosquitto | status + Last Will (retained), no will on clean disconnect, retained cfg, QoS 1 held for an offline persistent session, reference ingest: validation, dead-letter topic, de-dup by `msg_id` |
| `12_ingest_rules` | none | topic grammar, payload rules (ULID, UTC, 500 points, quality), and that `subjects.md`, `streams.json` and `topic-map.md` agree |
| `20_nats_edge_cloud` | nats-server x2 | subjects `domain.entity.action`, headers, `Nats-Msg-Id` de-dup, edge to cloud sourcing over an outbound leaf, **link cut** (200 events while the cloud is away, then full catch-up in order, no duplicates), edge restart, replay adds nothing (T-OFF-01, 02, 04, 11) |
| `21_nats_consumers` | nats-server | every consumer of `streams.json` is accepted, poison message goes to the dead-letter subject after `max_deliver` without blocking others, second de-dup layer after the duplicate window (T-OFF-04, 08) |

## Defects these tests found (all fixed in this pack)

1. `nats/streams.json`: the dead-letter subject had no stream, so a failed message would have been lost (publish returned 503). `dlq.>` added.
2. `nats/streams.json`: the Rev 01 subjects `market.*`, `treasury.*`, `asset.*` were missing from the EDGE stream.
3. `mqtt/topic-map.md`: `edge-ingest` must also publish `mineos/v1/_dlq/#` (it rejects messages), and Mosquitto needs `per_listener_settings false` or QoS 1 messages for an offline persistent consumer are silently dropped. Details in topic-map section 8.

## Limits (be honest)

- The ingest consumer and the workers are **reference implementations** in `lib/`; the real edge services do not exist yet. The tests define what they must do.
- Mosquitto stands in for the broker. EMQX behaves differently in places (refuses denied SUBSCRIBE, binds client id to the certificate, has rate limits): the tests are written to hold for both where possible, but EMQX itself was **not** run.
- One-node NATS: `replicas: 3` of the cloud stream, JetStream cluster failover and authentication/credentials of the leaf link are **not** covered.
- No load test (message rates, backlog size, disk use during a multi-day outage). The 14 day / 20 GB retention remains an assumption.
- Time sync, certificate rotation and the 90-day secret rotation are runbook items, not tested here.
- Pre-existing processes in the WSL distro (a Mosquitto on port 1883 and `/usr/local/bin/nats-server`) were found, not started or changed by these tests.
