'use strict';
// MQTT security against a REAL Mosquitto configured per mqtt/topic-map.md section 6: T-SEC-03, T-SEC-04
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startMosquitto, stopMosquitto, pki, ROOT } = require('../lib/brokers');
const { connect, tryConnect, collect, tryPublish, waitFor, sleep, end, T } = require('../lib/mq');

before(async () => { await startMosquitto(); });
after(async () => { await stopMosquitto(); });

const telemetry = { v: 1, msg_id: '01J9ZP6T9W4E8K0X3N2R5Q7H1A', points: [{ tag: 'dsl-t01-level', ts: '2026-12-02T06:15:00.000Z', value: 18432.5, q: 0 }] };

describe('T-SEC-03: who can connect', () => {
  it('the broker config has a TLS listener only (no plaintext listener) and no anonymous access', () => {
    const conf = fs.readFileSync(path.join(ROOT, 'conf', 'mosquitto.conf'), 'utf8');
    const listeners = conf.split('\n').filter((l) => /^\s*listener\s/.test(l));
    assert.strictEqual(listeners.length, 1);
    for (const must of ['require_certificate true', 'use_identity_as_username true', 'allow_anonymous false', 'tls_version tlsv1.2', 'message_size_limit']) {
      assert.ok(conf.includes(must), `config must contain: ${must}`);
    }
  });
  it('a client without a certificate is refused (anonymous)', async () => {
    const r = await tryConnect('anon');
    assert.ok(r.refused, 'anonymous connection must fail');
  });
  it('a plain-text (non-TLS) client cannot talk to the TLS port', async () => {
    const r = await tryConnect('plain', {}, 'mqtt://127.0.0.1:18883');
    assert.ok(r.refused, 'plaintext must fail');
  });
  it('a certificate from another CA is refused even with the right name', async () => {
    const r = await tryConnect('dev-wb1', { cert: pki('rogue.crt'), key: pki('rogue.key') });
    assert.ok(r.refused, 'rogue CA certificate must fail');
  });
  it('a valid certificate connects', async () => {
    const r = await tryConnect('dev-wb1', { cert: pki('dev-wb1.crt'), key: pki('dev-wb1.key') });
    assert.ok(r.ok);
    await end(r.ok);
  });
});

describe('T-SEC-04: what each identity may publish and subscribe (deny by default)', () => {
  it('a device publishes its own telemetry and the alarm engine receives it', async () => {
    const eng = await connect('edge-alarm-engine');
    const { messages } = await collect(eng, 'mineos/v1/co/site-a/+/+/telemetry/#');
    const dev = await connect('dev-wb1');
    const topic = T('telemetry', 'dev-wb1');
    const r = await tryPublish(dev, topic, telemetry);
    assert.ok(r.accepted, JSON.stringify(r));
    await waitFor(() => messages.length > 0);
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(JSON.parse(messages[0].payload).msg_id, telemetry.msg_id);
    await end(eng, dev);
  });

  it('a device cannot publish under another device\'s topic', async () => {
    const ing = await connect('edge-ingest');
    const { messages } = await collect(ing, T('telemetry', 'dev-wb2'));
    const dev = await connect('dev-wb1');
    const r = await tryPublish(dev, T('telemetry', 'dev-wb2'), telemetry);
    assert.ok(!r.accepted && r.code === 135, `expected 135 not authorized, got ${JSON.stringify(r)}`);
    await sleep(500);
    assert.strictEqual(messages.length, 0);
    await end(ing, dev);
  });

  it('a device cannot publish cmd or cfg (no cmd ACL at all by default)', async () => {
    const dev = await connect('dev-wb1');
    for (const kind of ['cmd', 'cfg', 'ack']) {
      const r = await tryPublish(dev, T(kind, 'dev-wb1'), { v: 1 });
      assert.ok(!r.accepted && r.code === 135, `${kind}: ${JSON.stringify(r)}`);
    }
    await end(dev);
  });

  it('a device never receives telemetry of other devices (not by name, not by wildcard, not by #)', async () => {
    // Mosquitto accepts such a SUBSCRIBE and applies the read ACL when delivering; other brokers (EMQX) refuse the SUBSCRIBE.
    // Both are fine: what matters is that nothing is delivered.
    const eng = await connect('edge-alarm-engine');                                   // control: allowed to read telemetry
    const control = await collect(eng, 'mineos/v1/co/site-a/+/+/telemetry/#');
    const dev = await connect('dev-wb1');
    const watchers = [];
    for (const f of [T('telemetry', 'dev-wb2'), 'mineos/v1/co/site-a/+/+/telemetry/#', '#', 'mineos/v1/#']) {
      const sub = await dev.subscribeAsync(f, { qos: 1 }).catch(() => null);
      watchers.push({ f, sub });
    }
    const other = await connect('dev-wb2');
    assert.ok((await tryPublish(other, T('telemetry', 'dev-wb2'), telemetry)).accepted);
    await waitFor(() => control.messages.length > 0);
    assert.strictEqual(control.messages.length, 1, 'control subscriber must receive it');
    const leaked = [];
    dev.on('message', (t) => leaked.push(t));
    await sleep(700);
    assert.deepStrictEqual(leaked.filter((t) => t.includes('/telemetry')), [], 'device must not receive telemetry');
    await end(eng, dev, other);
  });

  it('a device may read its own cfg (retained, pushed by ingest)', async () => {
    const ing = await connect('edge-ingest');
    assert.ok((await tryPublish(ing, T('cfg', 'dev-wb1'), { v: 1, tags: ['a'] }, { qos: 1, retain: true })).accepted);
    const dev = await connect('dev-wb1');
    const { messages } = await collect(dev, T('cfg', 'dev-wb1'));
    await waitFor(() => messages.length > 0);
    assert.strictEqual(messages[0].retain, true);
    await end(ing, dev);
  });

  it('the gateway of site-a publishes telemetry, event, status, ack for any device of its site, and reads cmd and cfg', async () => {
    const gw = await connect('gw-site-a-1');
    for (const k of ['telemetry', 'event', 'status', 'ack']) {
      const r = await tryPublish(gw, T(k, 'dev-anything'), { v: 1 });
      assert.ok(r.accepted, `${k}: ${JSON.stringify(r)}`);
    }
    for (const f of [T('cmd', 'dev-anything'), T('cfg', 'dev-anything')]) {
      const g = await gw.subscribeAsync(f, { qos: 1 });
      assert.ok(g[0].qos < 128, `gateway must read ${f}`);
    }
    await end(gw);
  });

  it('the gateway of site-a cannot publish for site-b, cannot publish cmd or cfg, and cannot read telemetry', async () => {
    const gw = await connect('gw-site-a-1');
    assert.ok(!(await tryPublish(gw, T('telemetry', 'dev-x', '', { site: 'site-b' }), { v: 1 })).accepted);
    assert.ok(!(await tryPublish(gw, T('cmd', 'dev-x'), { v: 1 })).accepted);
    assert.ok(!(await tryPublish(gw, T('cfg', 'dev-x'), { v: 1 })).accepted);
    const eng = await connect('edge-alarm-engine');
    const control = await collect(eng, T('telemetry', 'dev-wb1'));
    const mine = await collect(gw, T('telemetry', 'dev-wb1'));              // subscribe is accepted or refused; delivery must not happen
    const dev = await connect('dev-wb1');
    assert.ok((await tryPublish(dev, T('telemetry', 'dev-wb1'), telemetry)).accepted);
    await waitFor(() => control.messages.length > 0);
    await sleep(500);
    assert.strictEqual(control.messages.length, 1);
    assert.strictEqual(mine.messages.length, 0, 'the gateway has no read right on telemetry');
    await end(gw, eng, dev);
  });

  it('edge-ingest publishes cfg, _sys and _dlq, reads the whole site, and cannot publish telemetry', async () => {
    const ing = await connect('edge-ingest');
    assert.ok((await tryPublish(ing, T('cfg', 'dev-wb1'), { v: 1 })).accepted);
    assert.ok((await tryPublish(ing, 'mineos/v1/_sys/site-a/ingest/lag', { v: 1, lag_s: 0 })).accepted);
    assert.ok((await tryPublish(ing, 'mineos/v1/_dlq/site-a/bad_json', { v: 1 })).accepted);
    assert.ok(!(await tryPublish(ing, T('telemetry', 'dev-wb1'), telemetry)).accepted);
    const g = await ing.subscribeAsync('mineos/v1/co/site-a/#', { qos: 1 });
    assert.ok(g[0].qos < 128);
    await end(ing);
  });

  it('the alarm engine is read-only', async () => {
    const eng = await connect('edge-alarm-engine');
    for (const t of [T('telemetry', 'dev-wb1'), T('status', 'dev-wb1'), 'mineos/v1/_sys/site-a/x', T('cfg', 'dev-wb1')]) {
      assert.ok(!(await tryPublish(eng, t, { v: 1 })).accepted, `must not publish ${t}`);
    }
    await end(eng);
  });

  it('a mismatching client id grants nothing: access follows the certificate name, not the client id', async () => {
    const ing = await connect('edge-ingest');
    const { messages } = await collect(ing, T('telemetry', 'dev-wb2'));
    const dev = await connect('dev-wb1', { clientId: 'dev-wb2' });          // cert says dev-wb1, client id claims dev-wb2
    const r = await tryPublish(dev, T('telemetry', 'dev-wb2'), telemetry);
    assert.ok(!r.accepted, 'client id spoofing must not give access to the other device topic');
    await sleep(400);
    assert.strictEqual(messages.length, 0);
    await end(ing, dev);
  });

  it('a payload above the size limit (256 KB) is refused', async () => {
    const dev = await connect('dev-wb1');
    const big = JSON.stringify({ v: 1, msg_id: 'x', pad: 'x'.repeat(300 * 1024) });
    const r = await tryPublish(dev, T('telemetry', 'dev-wb1'), big);
    const closed = await waitFor(() => !dev.connected, 2000);
    assert.ok(!r.accepted || closed, 'oversize message must be rejected or the connection dropped');
    await end(dev);
  });
});
