'use strict';
// MQTT behaviour against a real broker: status + Last Will, retained cfg, QoS 1, and the reference ingest pipeline
// (validation, dead-letter topic, de-duplication by msg_id). mqtt/topic-map.md sections 2 to 5.
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { startMosquitto, stopMosquitto } = require('../lib/brokers');
const { connect, collect, tryPublish, waitFor, sleep, end, T } = require('../lib/mq');
const { validateMessage, ulid } = require('../lib/ingest-rules');

before(async () => { await startMosquitto(); });
after(async () => { await stopMosquitto(); });

const pt = (i = 0, over = {}) => ({ tag: 'dsl-t01-level', ts: new Date(Date.UTC(2026, 11, 2, 6, i)).toISOString(), value: 100 + i, q: 0, ...over });
const tel = (points, over = {}) => ({ v: 1, msg_id: ulid(), points, ...over });

describe('status topic, Last Will and retained messages', () => {
  it('a device announces online (retained); a dropped connection publishes the Last Will "offline" (retained)', async () => {
    const statusTopic = T('status', 'dev-wb1');
    const dev = await connect('dev-wb1', { will: { topic: statusTopic, payload: JSON.stringify({ v: 1, state: 'offline' }), qos: 1, retain: true } });
    assert.ok((await tryPublish(dev, statusTopic, { v: 1, state: 'online', fw: '1.4.2' }, { qos: 1, retain: true })).accepted);

    const eng = await connect('edge-alarm-engine');
    const first = await collect(eng, statusTopic);
    await waitFor(() => first.messages.length > 0);
    assert.strictEqual(JSON.parse(first.messages[0].payload).state, 'online');
    assert.strictEqual(first.messages[0].retain, true, 'late joiners must get the retained state');

    dev.stream.destroy();                                                        // abrupt loss, not a clean disconnect
    await waitFor(() => first.messages.length > 1, 5000);
    assert.strictEqual(JSON.parse(first.messages[first.messages.length - 1].payload).state, 'offline');

    const late = await connect('edge-alarm-engine', { clientId: 'edge-alarm-engine-2' });
    const l = await collect(late, statusTopic);
    await waitFor(() => l.messages.length > 0);
    assert.strictEqual(JSON.parse(l.messages[0].payload).state, 'offline');
    assert.strictEqual(l.messages[0].retain, true);
    await end(eng, late);
  });

  it('a clean disconnect does not fire the Last Will', async () => {
    const statusTopic = T('status', 'dev-wb2');
    const dev = await connect('dev-wb2', { will: { topic: statusTopic, payload: JSON.stringify({ v: 1, state: 'offline' }), qos: 1, retain: false } });
    const eng = await connect('edge-alarm-engine');
    const c = await collect(eng, statusTopic);
    await dev.endAsync();                                                        // DISCONNECT packet
    await sleep(600);
    assert.strictEqual(c.messages.length, 0);
    await end(eng);
  });

  it('a retained cfg is delivered to a device that connects later (gateway or device reconfigured after reboot)', async () => {
    const ing = await connect('edge-ingest');
    await tryPublish(ing, T('cfg', 'dev-wb1'), { v: 1, tags: ['dsl-t01-level'], poll_s: 60 }, { qos: 1, retain: true });
    const dev = await connect('dev-wb1');
    const c = await collect(dev, T('cfg', 'dev-wb1'));
    await waitFor(() => c.messages.length > 0);
    assert.deepStrictEqual(JSON.parse(c.messages[0].payload).tags, ['dsl-t01-level']);
    await end(ing, dev);
  });

  it('QoS 1 telemetry: a subscriber that was offline and has a persistent session gets what was sent meanwhile', async () => {
    const eng1 = await connect('edge-alarm-engine', { clientId: 'engine-persist', clean: false, protocolVersion: 4 });
    await eng1.subscribeAsync(T('telemetry', 'dev-wb1'), { qos: 1 });
    await eng1.endAsync();
    const dev = await connect('dev-wb1');
    for (let i = 0; i < 3; i++) await tryPublish(dev, T('telemetry', 'dev-wb1'), tel([pt(i)]));
    const eng2 = await connect('edge-alarm-engine', { clientId: 'engine-persist', clean: false, protocolVersion: 4 });
    const got = [];
    eng2.on('message', (t, p) => got.push(JSON.parse(p.toString()).msg_id));
    await waitFor(() => got.length >= 3, 4000);
    assert.strictEqual(got.length, 3, 'the broker must hold the QoS 1 messages for the persistent session');
    await end(dev, eng2);
  });
});

describe('reference ingest pipeline on the real broker (validation, DLQ, de-duplication)', () => {
  it('valid telemetry is accepted once; the same msg_id sent again is acknowledged but not processed twice; bad input goes to the dead-letter topic', async () => {
    const ing = await connect('edge-ingest');
    const state = { seen: new Set(), knownTags: new Set(['dsl-t01-level']) };
    const accepted = [];
    ing.on('message', async (topic, payload) => {
      if (topic.startsWith('mineos/v1/_dlq/')) return;
      const r = validateMessage(topic, payload.toString(), state);
      if (!r.ok) await tryPublish(ing, `mineos/v1/_dlq/site-a/${r.reason}`, { v: 1, topic, reason: r.reason, original: payload.toString().slice(0, 2000) });
      else if (!r.duplicate) accepted.push(r.msg_id);
    });
    await ing.subscribeAsync('mineos/v1/co/site-a/+/+/telemetry/#', { qos: 1 });
    const dlq = await connect('edge-ingest', { clientId: 'edge-ingest-dlq-watch' });
    const d = await collect(dlq, 'mineos/v1/_dlq/#');

    const gw = await connect('gw-site-a-1');
    const topic = T('telemetry', 'dev-wb1');
    const good = tel([pt(0), pt(1)]);
    await tryPublish(gw, topic, good);
    await tryPublish(gw, topic, good);                                                                    // QoS 1 redelivery / gateway retry: same msg_id
    await tryPublish(gw, topic, '{not json');                                                             // bad_json
    await tryPublish(gw, topic, { v: 2, msg_id: ulid(), points: [pt()] });                                // unknown_version
    await tryPublish(gw, topic, tel([pt(0, { tag: 'no-such-tag' })]));                                    // unknown_tag
    await tryPublish(gw, topic, tel([pt(0, { ts: '2026-12-02T06:00:00+02:00' })]));                       // bad_ts (not UTC)
    await tryPublish(gw, topic, tel(Array.from({ length: 501 }, (_, i) => pt(i % 50))));                  // bad_points (>500)
    await tryPublish(gw, topic, tel([pt(0, { q: 7 })]));                                                  // bad_quality

    await waitFor(() => d.messages.length >= 6, 5000);
    assert.deepStrictEqual(accepted, [good.msg_id], 'the valid message is processed exactly once');
    const reasons = d.messages.map((m) => JSON.parse(m.payload).reason).sort();
    assert.deepStrictEqual(reasons, ['bad_json', 'bad_points', 'bad_quality', 'bad_ts', 'unknown_tag', 'unknown_version']);
    for (const m of d.messages) assert.match(m.topic, /^mineos\/v1\/_dlq\/site-a\/[a-z_]+$/);
    await end(ing, dlq, gw);
  });

  it('the dead-letter publish is only possible for edge-ingest (a device cannot forge DLQ entries)', async () => {
    const dev = await connect('dev-wb1');
    const r = await tryPublish(dev, 'mineos/v1/_dlq/site-a/bad_json', { v: 1 });
    assert.ok(!r.accepted);
    await end(dev);
  });
});
