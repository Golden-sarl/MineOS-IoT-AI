'use strict';
// Offline/sync behaviour at API level: T-OFF-04, T-OFF-05, T-OFF-06, T-OFF-09
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { boot } = require('../lib/boot');
const { client, SITE_A } = require('../lib/client');
const { expectProblem, expectStatus } = require('../lib/spec');
const fx = require('../lib/fixtures');

let env, api;
before(async () => { env = await boot(); api = client(env.base); });
after(() => env.close());

describe('idempotency', () => {
  it('T-OFF-05: same key and same body return the original response, one row', async () => {
    const body = { siteId: SITE_A, code: fx.uniq('DEV'), type: 'weighbridge_indicator', location: 'wb1', protocol: 'rs232_ip' };
    const a = await api.post('/iot/devices', { as: 'alice', body, key: 'key-device-0001' });
    const b = await api.post('/iot/devices', { as: 'alice', body, key: 'key-device-0001' });
    expectStatus(a, 201); expectStatus(b, 201);
    assert.strictEqual(a.json.id, b.json.id);
    const l = await api.get(`/iot/devices?siteId=${SITE_A}`, { as: 'alice' });
    assert.strictEqual(l.json.items.filter((d) => d.code === body.code).length, 1);
  });

  it('T-OFF-06: same key and a different body is 422 and writes nothing', async () => {
    const code1 = fx.uniq('DEV'), code2 = fx.uniq('DEV');
    const base = { siteId: SITE_A, type: 'weighbridge_indicator', location: 'wb1', protocol: 'rs232_ip' };
    expectStatus(await api.post('/iot/devices', { as: 'alice', body: { ...base, code: code1 }, key: 'key-device-0002' }), 201);
    expectProblem(await api.post('/iot/devices', { as: 'alice', body: { ...base, code: code2 }, key: 'key-device-0002' }), 422);
    const l = await api.get(`/iot/devices?siteId=${SITE_A}`, { as: 'alice' });
    assert.ok(!l.json.items.some((d) => d.code === code2));
  });

  it('a write without Idempotency-Key is refused', async () => {
    const body = { siteId: SITE_A, code: fx.uniq('DEV'), type: 'x', location: 'x', protocol: 'x' };
    expectProblem(await api.post('/iot/devices', { as: 'alice', key: null, body }), 422);
  });

  it('T-OFF-09: a phone retrying a manual entry 5 times on bad Wi-Fi creates one entry', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const body = { siteId: SITE_A, observedAt: '2026-12-02T06:00:00Z', value: 183.4, uom: 'L', source: 'manual' };
    const ids = new Set();
    for (let i = 0; i < 5; i++) {
      const r = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body, key: 'phone-retry-0001' });
      expectStatus(r, 201); ids.add(r.json.id);
    }
    assert.strictEqual(ids.size, 1);
    const l = await api.get(`/iot/fields/${f}/entries?siteId=${SITE_A}`, { as: 'alice' });
    assert.strictEqual(l.json.length, 1);
  });

  it('T-OFF-04: replaying a reading batch, even split differently, creates no duplicates', async () => {
    const dev = await fx.device(api); const tg = await fx.tag(api, dev);
    const pts = Array.from({ length: 20 }, (_, i) => ({ tag: tg.code, ts: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), value: i }));
    const first = await api.post('/iot/readings:batch', { as: 'alice', body: { points: pts } });
    assert.strictEqual(first.json.accepted, 20);
    const replay = await api.post('/iot/readings:batch', { as: 'alice', body: { points: pts } });
    assert.deepStrictEqual([replay.json.accepted, replay.json.duplicates], [0, 20]);
    const split = await api.post('/iot/readings:batch', { as: 'alice', body: { points: pts.slice(5, 15) } });
    assert.deepStrictEqual([split.json.accepted, split.json.duplicates], [0, 10]);
    const q = await api.get(`/iot/readings?tagId=${tg.id}&from=2026-12-01T00:00:00Z&to=2026-12-01T23:59:59Z&resolution=raw`, { as: 'alice' });
    assert.strictEqual(q.json.points.length, 20);
  });

  it('a batch above 500 points is refused; unknown tags are rejected, not silently dropped', async () => {
    const big = Array.from({ length: 501 }, (_, i) => ({ tag: 'x', ts: new Date(i * 1000).toISOString(), value: 1 }));
    expectProblem(await api.post('/iot/readings:batch', { as: 'alice', body: { points: big } }), 422);
    const r = await api.post('/iot/readings:batch', { as: 'alice', body: { points: [{ tag: 'no-such-tag', ts: '2026-12-01T00:00:00Z', value: 1 }] } });
    assert.strictEqual(r.json.accepted, 0);
    assert.strictEqual(r.json.rejected.length, 1);
  });
});
