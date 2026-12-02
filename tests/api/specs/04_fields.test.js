'use strict';
// Sensor-ready fields: source switching, maker-checker, reversal-only corrections (T-DAT-05, T-DAT-14, T-SEC-09, T-SEC-18)
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { boot } = require('../lib/boot');
const { client, SITE_A } = require('../lib/client');
const { expectSchema, expectProblem, expectStatus } = require('../lib/spec');
const fx = require('../lib/fixtures');

let env, api;
before(async () => { env = await boot(); api = client(env.base); });
after(() => env.close());

const entry = (over = {}) => ({ siteId: SITE_A, observedAt: '2026-12-02T06:00:00Z', value: 100, uom: 'L', source: 'manual', ...over });

describe('field entries', () => {
  it('manual is the source in force until a switch is approved', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const s = await api.get(`/iot/fields/${f}/source?siteId=${SITE_A}`, { as: 'alice' });
    expectStatus(s, 200); expectSchema('FieldSource', s.json);
    assert.strictEqual(s.json.source, 'manual');
    const e = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry() });
    expectStatus(e, 201); expectSchema('FieldEntry', e.json);
    assert.strictEqual(e.json.isShadow, false);
  });

  it('validates entries (value number, known source, required fields)', async () => {
    const f = fx.field('ims.x');
    expectProblem(await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ value: 'a lot' }) }), 422);
    expectProblem(await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ source: 'guess' }) }), 422);
    expectProblem(await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: { siteId: SITE_A } }), 422);
  });

  it('T-SEC-09 / T-SEC-18: the maker cannot approve their own source switch; a checker can', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const dev = await fx.device(api); const tg = await fx.tag(api, dev);
    const sw = await api.post(`/iot/fields/${f}/source`, { as: 'alice', body: { siteId: SITE_A, source: 'device', tagId: tg.id, effectiveFrom: '2026-12-01T00:00:00Z' } });
    expectStatus(sw, 201); expectSchema('FieldSource', sw.json);
    assert.strictEqual(sw.json.approvedBy, null);
    expectProblem(await api.post(`/iot/field-sources/${sw.json.id}/approve`, { as: 'alice' }), 403);
    const ok = await api.post(`/iot/field-sources/${sw.json.id}/approve`, { as: 'bob' });
    expectStatus(ok, 200); assert.ok(ok.json.approvedBy);
    expectProblem(await api.post(`/iot/field-sources/${sw.json.id}/approve`, { as: 'bob' }), 409);
  });

  it('a device source needs a tag', async () => {
    const f = fx.field('ims.x');
    expectProblem(await api.post(`/iot/fields/${f}/source`, { as: 'alice', body: { siteId: SITE_A, source: 'device', effectiveFrom: '2026-12-01T00:00:00Z' } }), 422);
  });

  it('T-DAT-05: after cutover the same field takes device values and refuses manual ones', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const dev = await fx.device(api); const tg = await fx.tag(api, dev);
    const sw = await api.post(`/iot/fields/${f}/source`, { as: 'alice', body: { siteId: SITE_A, source: 'device', tagId: tg.id, effectiveFrom: '2026-12-01T00:00:00Z' } });
    await api.post(`/iot/field-sources/${sw.json.id}/approve`, { as: 'bob' });
    const cur = await api.get(`/iot/fields/${f}/source?siteId=${SITE_A}&at=2026-12-02T00:00:00Z`, { as: 'alice' });
    assert.strictEqual(cur.json.source, 'device');
    const before = await api.get(`/iot/fields/${f}/source?siteId=${SITE_A}&at=2026-11-30T00:00:00Z`, { as: 'alice' });
    assert.strictEqual(before.json.source, 'manual', 'effective-dated: manual before the switch');
    expectProblem(await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ source: 'manual' }) }), 409);
    const d = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ source: 'device', tagId: tg.id }) });
    expectStatus(d, 201); assert.strictEqual(d.json.isShadow, false);
  });

  it('T-DAT-14: an import-fed field (e.g. LME price) accepts import and refuses manual edits', async () => {
    const f = fx.field('market.price.daily');
    const sw = await api.post(`/iot/fields/${f}/source`, { as: 'alice', body: { siteId: SITE_A, source: 'import', effectiveFrom: '2026-12-01T00:00:00Z' } });
    expectStatus(sw, 201);
    await api.post(`/iot/field-sources/${sw.json.id}/approve`, { as: 'bob' });
    expectProblem(await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ source: 'manual', value: 9999 }) }), 409);
    expectStatus(await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ source: 'import', value: 2450.5, uom: 'USD/t' }) }), 201);
  });
});

describe('corrections are reversal + new entry (no edit, no delete)', () => {
  it('there is no PUT, PATCH or DELETE on field entries', async () => {
    const f = fx.field('ims.x');
    const e = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry() });
    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      const r = await api.call(m, `/iot/fields/${f}/entries`, { as: 'alice', body: {} });
      assert.ok([404, 405].includes(r.status), `${m} must not exist, got ${r.status}`);
      const r2 = await api.call(m, `/iot/field-entries/${e.json.id}`, { as: 'alice', body: {} });
      assert.ok([404, 405].includes(r2.status), `${m} on an entry must not exist, got ${r2.status}`);
    }
  });

  it('reverse then enter again: the effective view shows only the new value', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const wrong = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ value: 100 }) });
    const rev = await api.post(`/iot/field-entries/${wrong.json.id}/reversal`, { as: 'alice', body: { reason: 'typed wrong volume' } });
    expectStatus(rev, 201); expectSchema('FieldEntry', rev.json);
    assert.strictEqual(rev.json.reversalOfId, wrong.json.id);
    assert.strictEqual(rev.json.value, -100);
    const right = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry({ value: 110 }) });
    const eff = await api.get(`/iot/fields/${f}/entries?siteId=${SITE_A}`, { as: 'alice' });
    assert.deepStrictEqual(eff.json.map((e) => e.id), [right.json.id]);
  });

  it('an entry can be reversed once; a reversal cannot be reversed; a reason is required', async () => {
    const f = fx.field('ims.x');
    const e = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: entry() });
    expectProblem(await api.post(`/iot/field-entries/${e.json.id}/reversal`, { as: 'alice', body: { reason: 'no' } }), 422);
    const r = await api.post(`/iot/field-entries/${e.json.id}/reversal`, { as: 'alice', body: { reason: 'duplicate entry' } });
    expectStatus(r, 201);
    expectProblem(await api.post(`/iot/field-entries/${e.json.id}/reversal`, { as: 'alice', body: { reason: 'second time' } }), 409);
    expectProblem(await api.post(`/iot/field-entries/${r.json.id}/reversal`, { as: 'alice', body: { reason: 'reverse the reversal' } }), 409);
  });
});
