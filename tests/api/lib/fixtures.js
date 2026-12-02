'use strict';
const assert = require('assert');
const { SITE_A } = require('./client');

let n = 0;
const uniq = (p) => `${p}-${process.pid}-${Date.now().toString(36)}-${++n}`;

async function device(api, { site = SITE_A, as = 'alice' } = {}) {
  const r = await api.post('/iot/devices', { as, body: { siteId: site, code: uniq('DEV'), type: 'diesel_tank_probe', location: 'tank 1', protocol: 'modbus_tcp' } });
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  return r.json;
}
async function tag(api, dev, { as = 'alice', ...extra } = {}) {
  const r = await api.post(`/iot/devices/${dev.id}/tags`, { as, body: { code: uniq('TAG'), measure: 'level', uom: 'L', expectedIntervalS: 60, ...extra } });
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  return r.json;
}
// maker alice proposes, checker bob approves
async function approvedThreshold(api, body) {
  const p = await api.post('/iot/thresholds', { as: 'alice', body: { scopeType: 'global', effectiveFrom: '2026-01-01T00:00:00Z', ...body } });
  assert.strictEqual(p.status, 201, JSON.stringify(p.json));
  const d = await api.post(`/iot/thresholds/${p.json.id}/decision`, { as: 'bob', body: { decision: 'approved' } });
  assert.strictEqual(d.status, 200, JSON.stringify(d.json));
  return d.json;
}
const field = (p) => uniq(p);
module.exports = { uniq, device, tag, approvedThreshold, field };
