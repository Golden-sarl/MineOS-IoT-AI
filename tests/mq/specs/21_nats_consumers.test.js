'use strict';
// NATS consumers on a real server: the consumers in nats/streams.json are accepted by the server, a poison message goes to
// the dead-letter subject without blocking the rest, and the second dedupe layer (idempotency key in the consumer) works
// after the JetStream duplicate window has passed. T-OFF-04, T-OFF-08 and nats/subjects.md section 5.
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { AckPolicy, nanos, headers, RetentionPolicy, StorageType } = require('nats');
const { startNats, stopNats } = require('../lib/brokers');
const H = require('../lib/nats-helpers');

let nc, js, jsm;
before(async () => {
  await startNats('edge');
  nc = await H.edgeConn(); js = nc.jetstream(); jsm = await nc.jetstreamManager();
  await jsm.streams.add(H.edgeStreamConfig());
});
after(async () => { try { await nc.close(); } catch (e) { /* closed */ } await stopNats('edge'); });

describe('consumers declared in nats/streams.json', () => {
  it('the server accepts every edge consumer (explicit ack, filters inside the stream subjects, backoff rules)', async () => {
    for (const c of H.STREAMS.consumers.filter((x) => x.stream === 'EDGE')) {
      const cfg = { durable_name: c.durable, ack_policy: AckPolicy.Explicit, max_deliver: c.max_deliver, filter_subjects: c.filter_subjects };
      if (c.backoff) cfg.backoff = c.backoff.map((b) => nanos(parseDur(b)));
      const info = await jsm.consumers.add('EDGE', cfg);
      assert.strictEqual(info.config.durable_name, c.durable);
    }
  });
  it('the dead-letter subject has a stream behind it (an event nobody can store is an event lost)', async () => {
    const ack = await js.publish('dlq.message.failed', Buffer.from('{}'));
    assert.strictEqual(ack.stream, 'EDGE');
  });
});

function parseDur(s) { const m = /^(\d+)(ms|s|m)$/.exec(s); const v = Number(m[1]); return m[2] === 'ms' ? v : m[2] === 's' ? v * 1000 : v * 60000; }

describe('poison message handling (reference worker)', () => {
  it('after max_deliver attempts the poison message goes to dlq.message.failed with its headers and the error; the others are processed once, in order', async () => {
    // fresh streams so counts are exact (stream subjects may not overlap, so the full EDGE stream is removed for these tests)
    await jsm.streams.delete('EDGE');
    await jsm.streams.add(H.edgeStreamConfig({ name: 'WORK', subjects: ['maint.workorder.created', 'dlq.work.failed'] }));
    for (let i = 1; i <= 6; i++) await H.publishEvent(js, 'maint.workorder.created', { i, poison: i === 3 }, { msgId: `wo-${i}` });

    const MAX = 3;
    await jsm.consumers.add('WORK', { durable_name: 'worker', ack_policy: AckPolicy.Explicit, max_deliver: MAX, ack_wait: nanos(700), filter_subject: 'maint.workorder.created' });
    const c = await js.consumers.get('WORK', 'worker');
    const done = [], attempts = {};
    const t0 = Date.now();
    while (Date.now() - t0 < 12000 && done.length < 5) {
      const batch = await c.fetch({ max: 10, expires: 1000 });
      for await (const m of batch) {
        const id = m.headers.get('Nats-Msg-Id');
        attempts[id] = (attempts[id] || 0) + 1;
        const body = JSON.parse(Buffer.from(m.data).toString());
        if (body.poison) {
          if (m.info.deliveryCount >= MAX) {
            const h = headers();
            for (const [k, v] of m.headers) h.set(k, v[0]);
            h.set('Mineos-Error', 'poison payload');
            h.set('Mineos-Original-Subject', m.subject);
            await js.publish('dlq.work.failed', Buffer.from(JSON.stringify(body)), { headers: h, msgID: `dlq-${id}` });
            m.term();
          } else m.nak();
        } else { done.push(id); m.ack(); }
      }
    }
    assert.deepStrictEqual(done, ['wo-1', 'wo-2', 'wo-4', 'wo-5', 'wo-6'], 'healthy messages processed once, in order, not blocked by the poison one');
    assert.strictEqual(attempts['wo-3'], MAX, 'the poison message was tried exactly max_deliver times');
    const dlq = await H.readAll(nc, 'WORK', 100);
    const dead = dlq.filter((r) => r.subject === 'dlq.work.failed');
    assert.strictEqual(dead.length, 1);
    assert.strictEqual(dead[0].headers.get('Nats-Msg-Id'), 'dlq-wo-3');
    assert.strictEqual(dead[0].headers.get('Mineos-Error'), 'poison payload');
    assert.strictEqual(dead[0].headers.get('Mineos-Site'), 'site-a', 'original headers are kept');
  });
});

describe('two-layer de-duplication (JetStream window, then the consumer)', () => {
  it('after the duplicate window the same event id is stored again; the consumer\'s idempotency key still processes it once', async () => {
    await jsm.streams.add(H.edgeStreamConfig({ name: 'DUP', subjects: ['ims.movement.requested'], duplicate_window: nanos(2000) }));
    const body = { key: 'idem-fuel-0001', litres: 183.4 };
    const a = await H.publishEvent(js, 'ims.movement.requested', body, { msgId: 'same-id' });
    const b = await H.publishEvent(js, 'ims.movement.requested', body, { msgId: 'same-id' });
    assert.strictEqual(a.duplicate, false);
    assert.strictEqual(b.duplicate, true, 'inside the window JetStream de-duplicates');
    await H.sleep(3200);                                                         // outage longer than the duplicate window
    const c2 = await H.publishEvent(js, 'ims.movement.requested', body, { msgId: 'same-id' });
    assert.strictEqual(c2.duplicate, false, 'outside the window JetStream cannot know: the second layer must');
    assert.strictEqual((await jsm.streams.info('DUP')).state.messages, 2);

    // reference consumer: processing is keyed by the business idempotency key (in the database: ON CONFLICT DO NOTHING)
    const processed = new Set(); let posted = 0;
    const consumer = await jsm.consumers.add('DUP', { ack_policy: AckPolicy.Explicit });
    const c = await js.consumers.get('DUP', consumer.name);
    const batch = await c.fetch({ max: 10, expires: 1500 });
    for await (const m of batch) {
      const k = JSON.parse(Buffer.from(m.data).toString()).key;
      if (!processed.has(k)) { processed.add(k); posted++; }
      m.ack();
    }
    assert.strictEqual(posted, 1, 'one journal for one business event, however many copies arrive');
  });
});
