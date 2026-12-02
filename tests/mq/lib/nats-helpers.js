'use strict';
const fs = require('fs');
const path = require('path');
const { connect, nanos, headers, RetentionPolicy, StorageType, DiscardPolicy, AckPolicy } = require('nats');
const { isValidSubject } = require('./ingest-rules');

const STREAMS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'nats', 'streams.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const edgeConn = () => connect({ servers: '127.0.0.1:14222', maxReconnectAttempts: 20, reconnectTimeWait: 500 });
const hubConn = () => connect({ servers: '127.0.0.1:14223', maxReconnectAttempts: 20, reconnectTimeWait: 500 });

const dur = (s) => { const m = /^(\d+)h$/.exec(s); if (!m) throw new Error('unsupported duration ' + s); return nanos(Number(m[1]) * 3600 * 1000); };

// Stream configs come from nats/streams.json. Only the size is reduced for the test disk, and replicas are 1 (a single-node test
// cannot prove the replicas: 3 of the cloud stream; that needs a 3-node cluster).
function edgeStreamConfig(over = {}) {
  const s = STREAMS.streams.find((x) => x.name === 'EDGE');
  return { name: s.name, subjects: s.subjects, retention: RetentionPolicy.Limits, storage: StorageType.File, max_age: dur(s.max_age),
    max_bytes: 100 * 1024 * 1024, num_replicas: 1, duplicate_window: dur(s.duplicate_window), discard: DiscardPolicy.New, ...over };
}
function cloudStreamConfig(over = {}) {
  const s = STREAMS.streams.find((x) => x.name === 'CLOUD');
  return { name: s.name, retention: RetentionPolicy.Limits, storage: StorageType.File, max_age: dur(s.max_age), num_replicas: 1,
    duplicate_window: dur(s.duplicate_window), discard: DiscardPolicy.Old,
    sources: [{ name: 'EDGE', external: { api: '$JS.edge.API' } }], ...over };
}

async function waitLeaf(hub, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    try { await hub.request('$JS.edge.API.INFO', '', { timeout: 800 }); return; } catch (e) { /* not routed yet */ }
    if (Date.now() - t0 > ms) throw new Error('leaf node link to the edge did not come up');
    await sleep(300);
  }
}

async function count(nc, stream) { const jsm = await nc.jetstreamManager(); return (await jsm.streams.info(stream)).state.messages; }
async function waitCount(nc, stream, n, ms = 20000) {
  const t0 = Date.now(); let c = -1;
  while (Date.now() - t0 < ms) { c = await count(nc, stream); if (c >= n) return c; await sleep(250); }
  return c;
}

// Reference PUBLISHER for the rules in nats/subjects.md: subject = domain.entity.action, Nats-Msg-Id = idempotency key,
// site/company/event time/schema in headers. The real services must behave the same way.
async function publishEvent(js, subject, payload, { msgId, site = 'site-a', company = 'co', schema = `${subject}/1`, eventTs = new Date().toISOString(), extra = {} } = {}) {
  if (!isValidSubject(subject)) throw new Error(`subject "${subject}" is not domain.entity.action`);
  if (!msgId) throw new Error('every event needs an idempotency key (Nats-Msg-Id)');
  const h = headers();
  h.set('Mineos-Site', site); h.set('Mineos-Company', company); h.set('Mineos-Event-Ts', eventTs); h.set('Mineos-Schema', schema);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return js.publish(subject, Buffer.from(JSON.stringify(payload)), { msgID: msgId, headers: h });
}

// Read a stream in order by sequence number (a direct-get loop; an ordered-consumer fetch returns at most one batch).
async function readAll(nc, stream, max) {
  const jsm = await nc.jetstreamManager();
  const info = await jsm.streams.info(stream);
  const out = [];
  for (let seq = info.state.first_seq; seq <= info.state.last_seq && out.length < max; seq++) {
    let m;
    try { m = await jsm.streams.getMessage(stream, { seq }); } catch (e) { continue; }       // a deleted/expired seq
    out.push({ subject: m.subject, seq: m.seq, data: JSON.parse(Buffer.from(m.data).toString()), id: m.header && m.header.get('Nats-Msg-Id'), headers: m.header });
  }
  return out;
}

module.exports = { STREAMS, edgeConn, hubConn, edgeStreamConfig, cloudStreamConfig, waitLeaf, count, waitCount, publishEvent, readAll, sleep, dur, AckPolicy, nanos };
