'use strict';
// Parallel run, gap report, cutover gate (T-DAT-05, T-DAT-06, T-DAT-11, T-SEC-18)
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { boot } = require('../lib/boot');
const { client, SITE_A } = require('../lib/client');
const { expectSchema, expectProblem, expectStatus } = require('../lib/spec');
const fx = require('../lib/fixtures');

let env, api, tg;
const DAY = 86400000;
const midnight = Date.parse(new Date().toISOString().slice(0, 10));
const iso = (t) => new Date(t).toISOString();

before(async () => {
  env = await boot(); api = client(env.base);
  const dev = await fx.device(api); tg = await fx.tag(api, dev);
  // tolerance is a Control Centre setting (maker-checker), never a literal in code
  await fx.approvedThreshold(api, { ruleKey: 'gap.tolerance_pct', level: 'red', comparator: 'abs_pct_gt', value: 2, uom: '%' });
});
after(() => env.close());

const open = (field, days = 35, startedDaysAgo = 30) => api.post('/iot/parallel-runs', { as: 'alice', body: {
  siteId: SITE_A, fieldKey: field, tagId: tg.id, startedAt: iso(midnight - startedDaysAgo * DAY), plannedEnd: iso(midnight - startedDaysAgo * DAY + days * DAY) } });

async function feed(field, deviceFor) {            // 28 full days, yesterday back to 28 days ago
  for (let d = 28; d >= 1; d--) {
    const at = iso(midnight - d * DAY + 12 * 3600000);
    await api.post(`/iot/fields/${field}/entries`, { as: 'alice', body: { siteId: SITE_A, observedAt: at, value: 100, uom: 'L', source: 'manual' } });
    await api.post(`/iot/fields/${field}/entries`, { as: 'alice', body: { siteId: SITE_A, observedAt: at, value: deviceFor(d), uom: 'L', source: 'device', tagId: tg.id } });
  }
}

describe('parallel run', () => {
  it('T-DAT-06: duration must be 28 to 56 days', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    expectProblem(await open(f, 27), 422);
    expectProblem(await open(f, 57), 422);
    const ok = await open(f, 28);
    expectStatus(ok, 201); expectSchema('ParallelRun', ok.json);
  });

  it('only one open run per field', async () => {
    const f = fx.field('ims.x');
    expectStatus(await open(f), 201);
    expectProblem(await open(f), 409);
  });

  it('during a run the device value is shadow and manual stays the book of record', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    await open(f);
    const at = iso(midnight - 5 * DAY);
    const m = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: { siteId: SITE_A, observedAt: at, value: 100, uom: 'L', source: 'manual' } });
    const d = await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: { siteId: SITE_A, observedAt: at, value: 101, uom: 'L', source: 'device', tagId: tg.id } });
    assert.strictEqual(m.json.isShadow, false);
    assert.strictEqual(d.json.isShadow, true);
    const eff = await api.get(`/iot/fields/${f}/entries?siteId=${SITE_A}`, { as: 'alice' });
    assert.deepStrictEqual(eff.json.map((e) => e.id), [m.json.id]);
    const all = await api.get(`/iot/fields/${f}/entries?siteId=${SITE_A}&effective=false`, { as: 'alice' });
    assert.strictEqual(all.json.length, 2);
  });

  it('T-DAT-06: the gap report compares sensor and manual per day with the approved tolerance', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const run = await open(f);
    const at = iso(midnight - 3 * DAY + 12 * 3600000);
    await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: { siteId: SITE_A, observedAt: at, value: 100, uom: 'L', source: 'manual' } });
    await api.post(`/iot/fields/${f}/entries`, { as: 'alice', body: { siteId: SITE_A, observedAt: at, value: 101, uom: 'L', source: 'device', tagId: tg.id } });
    const g = await api.get(`/iot/parallel-runs/${run.json.id}/gap-report`, { as: 'alice' });
    expectStatus(g, 200); expectSchema('GapReport', g.json);
    const row = g.json.rows[0];
    assert.strictEqual(row.gapPct, 1);
    assert.strictEqual(row.tolerancePct, 2);
    assert.strictEqual(row.withinTolerance, true);
  });
});

describe('cutover gate (4 weeks within tolerance)', () => {
  it('T-DAT-11: cutover is refused with fewer than 28 days of data', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const run = await open(f);
    expectProblem(await api.post(`/iot/parallel-runs/${run.json.id}/close`, { as: 'bob', body: { decision: 'cutover' } }), 409);
  });

  it('T-SEC-18: the person who opened the run cannot close it', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const run = await open(f);
    expectProblem(await api.post(`/iot/parallel-runs/${run.json.id}/close`, { as: 'alice', body: { decision: 'extend' } }), 403);
  });

  it('T-DAT-11: one day outside tolerance blocks cutover; extend is still allowed', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const run = await open(f);
    await feed(f, (d) => (d === 10 ? 110 : 101));       // day 10: +10 % > 2 %
    const g = await api.get(`/iot/parallel-runs/${run.json.id}/gap-report`, { as: 'bob' });
    assert.strictEqual(g.json.rows.filter((r) => r.withinTolerance === false).length, 1);
    expectProblem(await api.post(`/iot/parallel-runs/${run.json.id}/close`, { as: 'bob', body: { decision: 'cutover' } }), 409);
    const ext = await api.post(`/iot/parallel-runs/${run.json.id}/close`, { as: 'bob', body: { decision: 'extend' } });
    expectStatus(ext, 200); assert.strictEqual(ext.json.decision, 'extend');
  });

  it('28 days all within tolerance: a second person can approve cutover; a closed run cannot be closed again', async () => {
    const f = fx.field('ims.diesel.issue_litres');
    const run = await open(f);
    await feed(f, () => 101);                            // +1 % every day
    const r = await api.post(`/iot/parallel-runs/${run.json.id}/close`, { as: 'bob', body: { decision: 'cutover' } });
    expectStatus(r, 200); expectSchema('ParallelRun', r.json);
    assert.strictEqual(r.json.status, 'closed');
    expectProblem(await api.post(`/iot/parallel-runs/${run.json.id}/close`, { as: 'bob', body: { decision: 'cutover' } }), 409);
  });
});
