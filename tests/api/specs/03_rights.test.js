'use strict';
// T-SEC-05, T-SEC-06: fail-closed rights, no leakage across sites
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { boot } = require('../lib/boot');
const { client, SITE_A, SITE_B } = require('../lib/client');
const { expectProblem, expectStatus } = require('../lib/spec');
const fx = require('../lib/fixtures');

let env, api, dev, tg;
before(async () => {
  env = await boot(); api = client(env.base);
  dev = await fx.device(api); tg = await fx.tag(api, dev);
  await api.post('/iot/readings:batch', { as: 'alice', body: { points: [{ tag: tg.code, ts: '2026-12-01T06:00:00Z', value: 5 }] } });
});
after(() => env.close());

describe('rights are fail-closed', () => {
  it('a user with no site rights gets 403 on every list', async () => {
    for (const p of [`/iot/devices?siteId=${SITE_A}`, `/iot/alarms?siteId=${SITE_A}`, `/ai/days-of-cover?siteId=${SITE_A}`, `/ai/draft-workrequests?siteId=${SITE_A}`]) {
      expectProblem(await api.get(p, { as: 'nobody' }), 403);
    }
  });

  it('a user of site B cannot list, read, tag or query site A data', async () => {
    expectProblem(await api.get(`/iot/devices?siteId=${SITE_A}`, { as: 'carol' }), 403);
    expectProblem(await api.get(`/iot/devices/${dev.id}`, { as: 'carol' }), 404);
    expectProblem(await api.post(`/iot/devices/${dev.id}/tags`, { as: 'carol', body: { code: fx.uniq('T'), measure: 'level', uom: 'L' } }), 404);
    expectProblem(await api.get(`/iot/readings?tagId=${tg.id}&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z`, { as: 'carol' }), 403);
  });

  it('a user cannot create a device on a site without rights', async () => {
    expectProblem(await api.post('/iot/devices', { as: 'carol', body: { siteId: SITE_A, code: fx.uniq('DEV'), type: 'x', location: 'x', protocol: 'x' } }), 403);
  });

  it('the other site sees none of site A in its own list', async () => {
    const r = await api.get(`/iot/devices?siteId=${SITE_B}`, { as: 'carol' });
    expectStatus(r, 200);
    assert.ok(!r.json.items.some((d) => d.id === dev.id));
  });

  it('a reading batch cannot write to a tag of another site (rejected as unknown)', async () => {
    const r = await api.post('/iot/readings:batch', { as: 'carol', body: { points: [{ tag: tg.code, ts: '2026-12-01T07:00:00Z', value: 9 }] } });
    assert.strictEqual(r.json.accepted, 0);
    assert.strictEqual(r.json.rejected[0].reason, 'unknown_tag');
  });

  it('field entries and source lookups are site-scoped', async () => {
    const f = fx.field('ims.x');
    expectProblem(await api.post(`/iot/fields/${f}/entries`, { as: 'carol', body: { siteId: SITE_A, observedAt: '2026-12-02T06:00:00Z', value: 1, uom: 'L', source: 'manual' } }), 403);
    expectProblem(await api.get(`/iot/fields/${f}/source?siteId=${SITE_A}`, { as: 'carol' }), 403);
  });
});
