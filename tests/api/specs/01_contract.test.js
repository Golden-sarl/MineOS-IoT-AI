'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { boot } = require('../lib/boot');
const { client, SITE_A } = require('../lib/client');
const { expectSchema, expectProblem, expectStatus } = require('../lib/spec');
const fx = require('../lib/fixtures');

let env, api;
before(async () => { env = await boot(); api = client(env.base); });
after(() => env.close());

describe('contract: basics (T-SEC-05, spine: correlation id, languages)', () => {
  it('GET /health is public', async () => {
    expectStatus(await api.get('/health', { auth: false }), 200);
  });
  it('rejects calls without a token (fail-closed)', async () => {
    const r = await api.get(`/iot/devices?siteId=${SITE_A}`, { auth: false });
    assert.ok([401, 403].includes(r.status), `got ${r.status}`);
  });
  it('echoes X-Correlation-Id and generates one when absent', async () => {
    const a = await api.get('/health', { auth: false, headers: { 'x-correlation-id': 'corr-123' } });
    assert.strictEqual(a.headers.get('x-correlation-id'), 'corr-123');
    const b = await api.get('/health', { auth: false });
    assert.ok(b.headers.get('x-correlation-id'));
  });
  it('honours Accept-Language fr/en/sw', async () => {
    for (const l of ['fr', 'en', 'sw']) {
      const r = await api.get('/health', { auth: false, headers: { 'accept-language': l } });
      assert.strictEqual(r.headers.get('content-language'), l);
    }
  });
  it('errors are application/problem+json matching the Problem schema', async () => {
    expectProblem(await api.get('/iot/devices/00000000-0000-4000-8000-000000000000', { as: 'alice' }), 404);
    expectProblem(await api.post('/iot/devices', { as: 'alice', body: { siteId: SITE_A } }), 422);
  });
});

describe('contract: devices, tags, readings, alarms match the OpenAPI schemas', () => {
  let dev, tg;
  it('creates and reads a device', async () => {
    dev = await fx.device(api);
    expectSchema('Device', dev);
    const g = await api.get(`/iot/devices/${dev.id}`, { as: 'alice' });
    expectStatus(g, 200); expectSchema('Device', g.json);
    const l = await api.get(`/iot/devices?siteId=${SITE_A}`, { as: 'alice' });
    expectStatus(l, 200); expectSchema('DevicePage', l.json);
    assert.ok(l.json.items.some((d) => d.id === dev.id));
  });
  it('rejects a duplicate device code (one master code per thing)', async () => {
    const r = await api.post('/iot/devices', { as: 'alice', body: { siteId: SITE_A, code: dev.code, type: 'diesel_tank_probe', location: 'x', protocol: 'modbus_tcp' } });
    expectProblem(r, 409);
  });
  it('creates a tag', async () => {
    tg = await fx.tag(api, dev, { mapsToField: 'ims.diesel.tank_level_l' });
    expectSchema('Tag', tg);
  });
  it('ingests readings and queries raw / 1h / 1d', async () => {
    const pts = [0, 1, 2].map((i) => ({ tag: tg.code, ts: new Date(Date.UTC(2026, 11, 1, 6, i * 10)).toISOString(), value: 100 + i, quality: 0 }));
    const r = await api.post('/iot/readings:batch', { as: 'alice', body: { points: pts } });
    expectStatus(r, 200); expectSchema('ReadingBatchResult', r.json);
    assert.deepStrictEqual([r.json.accepted, r.json.duplicates, r.json.rejected.length], [3, 0, 0]);
    for (const res of ['raw', '1h', '1d']) {
      const q = await api.get(`/iot/readings?tagId=${tg.id}&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z&resolution=${res}`, { as: 'alice' });
      expectStatus(q, 200); expectSchema('Series', q.json);
      assert.ok(q.json.points.length >= 1);
    }
  });
  it('lists, acknowledges and clears alarms', { skip: false }, async (t) => {
    if (!env.mock) return t.skip('needs the mock /__test endpoint');
    const seed = await api.post('/__test/alarms', { auth: false, key: null, body: { siteId: SITE_A, type: 'silent_device', ruleKey: 'device.silent', severity: 'red', tagId: tg.id } });
    const open = await api.get(`/iot/alarms?siteId=${SITE_A}`, { as: 'alice' });
    expectStatus(open, 200); expectSchema('AlarmPage', open.json);
    const alarm = open.json.items.find((a) => a.id === seed.json.id);
    assert.ok(alarm);
    const ack = await api.post(`/iot/alarms/${alarm.id}/acknowledge`, { as: 'alice', body: {} });
    expectStatus(ack, 200); expectSchema('Alarm', ack.json);
    expectProblem(await api.post(`/iot/alarms/${alarm.id}/clear`, { as: 'alice', body: { note: 'x' } }), 422);
    const clr = await api.post(`/iot/alarms/${alarm.id}/clear`, { as: 'alice', body: { note: 'cable fixed' } });
    expectStatus(clr, 200); assert.ok(clr.json.clearedAt);
    expectProblem(await api.post(`/iot/alarms/${alarm.id}/clear`, { as: 'alice', body: { note: 'again' } }), 409);
  });
  it('reports sync status', async () => {
    const r = await api.get('/sync/outbox', { as: 'alice' });
    expectStatus(r, 200); expectSchema('SyncStatus', r.json);
  });
});
