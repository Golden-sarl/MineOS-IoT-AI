'use strict';
// Maker-checker thresholds, overrides (T-SEC-09, T-SEC-15, T-SEC-18)
const { describe, it, before, after } = require('node:test');
const assert = require('assert');
const { boot } = require('../lib/boot');
const { client, SITE_A, id } = require('../lib/client');
const { expectSchema, expectProblem, expectStatus } = require('../lib/spec');
const fx = require('../lib/fixtures');

let env, api;
before(async () => { env = await boot(); api = client(env.base); });
after(() => env.close());

const prop = (over = {}) => ({ ruleKey: fx.uniq('tag.level.low'), level: 'red', scopeType: 'global', comparator: 'lt', value: 10, effectiveFrom: '2026-12-01T00:00:00Z', ...over });

describe('thresholds are effective-dated settings with maker-checker', () => {
  it('a proposal starts pending with the proposer as maker', async () => {
    const r = await api.post('/iot/thresholds', { as: 'alice', body: prop() });
    expectStatus(r, 201); expectSchema('Threshold', r.json);
    assert.strictEqual(r.json.status, 'pending');
    assert.strictEqual(r.json.makerId, id('alice'));
    assert.strictEqual(r.json.checkerId, null);
  });

  it('T-SEC-09: the maker cannot decide their own threshold; a different user can', async () => {
    const t = await api.post('/iot/thresholds', { as: 'alice', body: prop() });
    expectProblem(await api.post(`/iot/thresholds/${t.json.id}/decision`, { as: 'alice', body: { decision: 'approved' } }), 403);
    const d = await api.post(`/iot/thresholds/${t.json.id}/decision`, { as: 'bob', body: { decision: 'approved' } });
    expectStatus(d, 200); expectSchema('Threshold', d.json);
    assert.strictEqual(d.json.status, 'approved');
    assert.strictEqual(d.json.checkerId, id('bob'));
  });

  it('a decided threshold cannot be decided again (new version instead)', async () => {
    const t = await api.post('/iot/thresholds', { as: 'alice', body: prop() });
    expectStatus(await api.post(`/iot/thresholds/${t.json.id}/decision`, { as: 'bob', body: { decision: 'rejected' } }), 200);
    expectProblem(await api.post(`/iot/thresholds/${t.json.id}/decision`, { as: 'bob', body: { decision: 'approved' } }), 409);
  });

  it('validates proposals and decisions', async () => {
    expectProblem(await api.post('/iot/thresholds', { as: 'alice', body: prop({ level: 'purple' }) }), 422);
    expectProblem(await api.post('/iot/thresholds', { as: 'alice', body: prop({ value: 'ten' }) }), 422);
    const t = await api.post('/iot/thresholds', { as: 'alice', body: prop() });
    expectProblem(await api.post(`/iot/thresholds/${t.json.id}/decision`, { as: 'bob', body: { decision: 'maybe' } }), 422);
  });

  it('lists by status and rule', async () => {
    const rule = fx.uniq('rule');
    await api.post('/iot/thresholds', { as: 'alice', body: prop({ ruleKey: rule }) });
    const l = await api.get(`/iot/thresholds?ruleKey=${rule}&status=pending`, { as: 'alice' });
    expectStatus(l, 200);
    assert.strictEqual(l.json.length, 1);
    l.json.forEach((t) => expectSchema('Threshold', t));
  });
});

describe('overrides need a named supervisor, a reason and a photo', () => {
  const ov = (over = {}) => ({ siteId: SITE_A, subjectTable: 'iot.field_entries', subjectId: '99999999-0000-4000-8000-000000000009',
    supervisorId: id('bob'), reason: 'weighbridge indicator stuck, manual weight', photoRef: 'photo-001', ...over });

  it('T-SEC-15: a complete override by a requester with a different supervisor is recorded', async () => {
    expectStatus(await api.post('/iot/overrides', { as: 'alice', body: ov() }), 201);
  });
  it('T-SEC-15: missing reason, missing photo, or supervisor equal to requester is refused', async () => {
    expectProblem(await api.post('/iot/overrides', { as: 'alice', body: ov({ reason: '' }) }), 422);
    expectProblem(await api.post('/iot/overrides', { as: 'alice', body: ov({ photoRef: '' }) }), 422);
    expectProblem(await api.post('/iot/overrides', { as: 'alice', body: ov({ supervisorId: id('alice') }) }), 403);
  });
  it('an override cannot be made on a site without rights', async () => {
    expectProblem(await api.post('/iot/overrides', { as: 'carol', body: ov() }), 403);
  });
  it('is idempotent', async () => {
    const a = await api.post('/iot/overrides', { as: 'alice', body: ov(), key: 'override-key-0001' });
    const b = await api.post('/iot/overrides', { as: 'alice', body: ov(), key: 'override-key-0001' });
    assert.strictEqual(a.json.id, b.json.id);
  });
});
