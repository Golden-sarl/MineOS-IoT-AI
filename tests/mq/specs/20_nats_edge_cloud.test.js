'use strict';
// NATS JetStream on REAL servers: edge (domain "edge") and cloud hub (domain "hub") joined by a leaf node that the edge opens
// OUTBOUND. Offline-first and sync: T-OFF-01, T-OFF-02, T-OFF-04, T-OFF-08, T-OFF-11, subjects and dedupe from nats/subjects.md.
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startNats, stopNats, ROOT } = require('../lib/brokers');
const H = require('../lib/nats-helpers');

let edge, hub, ejs, ejsm, hjsm;
const ids = [];                         // every message id published, in order
let n = 0;
const send = async (subject = 'iot.reading.recorded') => {
  const id = `evt-${String(++n).padStart(6, '0')}`;
  ids.push(id);
  return H.publishEvent(ejs, subject, { n }, { msgId: id });
};
// compact diagnostics: which ids are missing, which are extra, and whether the order is the same
function sameIds(rows, expected) {
  const got = rows.map((r) => r.id);
  const missing = expected.filter((i) => !got.includes(i));
  const extra = got.filter((i) => !expected.includes(i));
  assert.deepStrictEqual({ count: got.length, missing: missing.slice(0, 5), extra: extra.slice(0, 5) }, { count: expected.length, missing: [], extra: [] });
  const firstDiff = got.findIndex((g, i) => g !== expected[i]);
  assert.strictEqual(firstDiff, -1, `order differs at index ${firstDiff}: got ${got[firstDiff]}, expected ${expected[firstDiff]}`);
}
const reconnect = async () => {
  edge = await H.edgeConn(); ejs = edge.jetstream(); ejsm = await edge.jetstreamManager();
};

before(async () => {
  await startNats('hub');
  await startNats('edge');
  edge = await H.edgeConn(); hub = await H.hubConn();
  ejs = edge.jetstream(); ejsm = await edge.jetstreamManager(); hjsm = await hub.jetstreamManager();
  await H.waitLeaf(hub);
  await ejsm.streams.add(H.edgeStreamConfig());
  await hjsm.streams.add(H.cloudStreamConfig());
});
after(async () => {
  for (const c of [edge, hub]) { try { await c.close(); } catch (e) { /* closed */ } }
  await stopNats('edge'); await stopNats('hub');
});

describe('edge stream built from nats/streams.json', () => {
  it('the outbound-only rule: the edge config has a leaf REMOTE and no leaf listener', () => {
    const conf = fs.readFileSync(path.join(ROOT, 'conf', 'nats-edge.conf'), 'utf8');
    assert.match(conf, /remotes:/);
    assert.doesNotMatch(conf, /leafnodes\s*{[^}]*\bport\s*:/s, 'the edge must not listen for leaf connections');
  });

  it('captures the catalogue subjects, and nothing outside the documented domains', async () => {
    const ack = await send('iot.reading.recorded');
    assert.strictEqual(ack.stream, 'EDGE');
    await assert.rejects(() => ejs.publish('unknown.thing.happened', Buffer.from('{}')), 'a subject outside the stream has no home');
  });

  it('the reference publisher refuses subjects that are not domain.entity.action and events without an idempotency key', async () => {
    await assert.rejects(() => H.publishEvent(ejs, 'iot.reading', {}, { msgId: 'x' }), /domain\.entity\.action/);
    await assert.rejects(() => H.publishEvent(ejs, 'iot.reading.recorded.extra', {}, { msgId: 'x' }), /domain\.entity\.action/);
    await assert.rejects(() => H.publishEvent(ejs, 'iot.reading.recorded', {}, {}), /idempotency key/);
  });

  it('every event carries the documented headers', async () => {
    const [m] = await H.readAll(edge, 'EDGE', 1);
    for (const k of ['Nats-Msg-Id', 'Mineos-Site', 'Mineos-Company', 'Mineos-Event-Ts', 'Mineos-Schema']) assert.ok(m.headers.get(k), `header ${k}`);
    assert.strictEqual(m.headers.get('Mineos-Schema'), 'iot.reading.recorded/1');
  });

  it('Nats-Msg-Id de-duplicates inside the duplicate window (first layer)', async () => {
    const before = await H.count(edge, 'EDGE');
    const a = await H.publishEvent(ejs, 'weighbridge.ticket.completed', { t: 1 }, { msgId: 'ticket-dup-1' });
    const b = await H.publishEvent(ejs, 'weighbridge.ticket.completed', { t: 1 }, { msgId: 'ticket-dup-1' });
    assert.strictEqual(a.duplicate, false);
    assert.strictEqual(b.duplicate, true);
    assert.strictEqual(await H.count(edge, 'EDGE'), before + 1);
    ids.push('ticket-dup-1');
  });
});

describe('edge to cloud over the leaf link', () => {
  it('everything published at the edge arrives in the cloud stream, in order, with ids and headers intact', async () => {
    for (let i = 0; i < 50; i++) await send();
    const edgeCount = await H.count(edge, 'EDGE');
    assert.strictEqual(await H.waitCount(hub, 'CLOUD', edgeCount), edgeCount);
    const rows = await H.readAll(hub, 'CLOUD', edgeCount);
    sameIds(rows, ids);
    assert.ok(rows.every((r) => r.headers.get('Mineos-Site') === 'site-a'));
  });

  it('T-OFF-01 / T-OFF-02: link cut. The cloud goes away for a while, the edge keeps accepting; on return the cloud catches up with no loss and no duplicates', async () => {
    await edge.flush();
    await stopNats('hub');                                                    // WAN/cloud down
    const during = [];
    for (let i = 0; i < 200; i++) { await send(i % 5 === 0 ? 'weighbridge.ticket.captured' : 'iot.reading.recorded'); during.push(ids[ids.length - 1]); }
    assert.strictEqual(during.length, 200, 'the edge accepted every message while the cloud was away');
    const edgeTotal = await H.count(edge, 'EDGE');

    await startNats('hub', { keep: true });                                   // cloud back
    try { await hub.close(); } catch (e) { /* old connection */ }
    hub = await H.hubConn(); hjsm = await hub.jetstreamManager();
    await H.waitLeaf(hub, 30000);
    assert.strictEqual(await H.waitCount(hub, 'CLOUD', edgeTotal, 40000), edgeTotal, 'the cloud must catch up completely');
    const rows = await H.readAll(hub, 'CLOUD', edgeTotal);
    sameIds(rows, ids);
    assert.strictEqual(new Set(rows.map((r) => r.id)).size, rows.length);
  });

  it('T-OFF-11: the edge restarts; its file-backed stream is still there and the cloud does not get duplicates', async () => {
    const before = await H.count(edge, 'EDGE');
    await edge.close();
    await stopNats('edge');
    await startNats('edge', { keep: true });
    await reconnect();
    assert.strictEqual(await H.count(edge, 'EDGE'), before, 'messages survive a restart (file storage)');
    await H.waitLeaf(hub, 30000);
    for (let i = 0; i < 10; i++) await send();
    const total = await H.count(edge, 'EDGE');
    assert.strictEqual(await H.waitCount(hub, 'CLOUD', total, 30000), total);
    await H.sleep(1500);
    assert.strictEqual(await H.count(hub, 'CLOUD'), total, 'no duplicates after the edge came back');
  });

  it('T-OFF-04: re-publishing already delivered events (same ids, e.g. an outbox replay) adds nothing in the edge or in the cloud', async () => {
    const before = await H.count(edge, 'EDGE');
    for (const id of ids.slice(-20)) {
      const ack = await H.publishEvent(ejs, 'iot.reading.recorded', { replay: true }, { msgId: id });
      assert.strictEqual(ack.duplicate, true, `${id} must be recognised as a duplicate`);
    }
    assert.strictEqual(await H.count(edge, 'EDGE'), before);
    await H.sleep(800);
    assert.strictEqual(await H.count(hub, 'CLOUD'), before);
  });
});
