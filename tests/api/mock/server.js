'use strict';
// In-memory MOCK of the MineOS IoT/AI API, written from api/openapi.yaml and the rules in the design pack.
// It exists so the service-level tests can be proven before the real NestJS service exists.
// It is NOT the product: when the real service exists, run the same tests with BASE_URL (see ../README.md).
const http = require('http');
const crypto = require('crypto');

function createMock() {
  const S = { devices: [], tags: [], readings: new Map(), alarms: [], entries: [], sources: [], runs: [],
              thresholds: [], overrides: [], ai: [], stock: [], idem: new Map() };
  const uuid = () => crypto.randomUUID();
  const nowIso = () => new Date().toISOString();
  const DAY = 86400000;
  const day = (t) => new Date(t).toISOString().slice(0, 10);

  const problem = (status, title, detail) => ({ status, body: { type: 'about:blank', title, status, detail } });
  const ok = (status, body) => ({ status, body });

  function principal(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer u=([0-9a-f-]{36});s=([^;]*)$/.exec(h);
    if (!m) return null;
    return { user: m[1], sites: m[2] ? m[2].split(',') : [] };
  }
  const canSite = (p, site) => !!site && p.sites.includes(site);
  const deviceVisible = (p, d) => d && canSite(p, d.siteId);

  function approvedThreshold(rule, level, site) {
    const rows = S.thresholds.filter(t => t.status === 'approved' && t.ruleKey === rule && t.level === level
      && (!t.siteId || t.siteId === site) && new Date(t.effectiveFrom) <= new Date());
    rows.sort((a, b) => (b.effectiveFrom > a.effectiveFrom ? 1 : -1));
    return rows[0] || null;
  }
  function sourceInForce(site, field, at) {
    const rows = S.sources.filter(s => s.siteId === site && s.fieldKey === field && s.approvedBy && new Date(s.effectiveFrom) <= new Date(at));
    rows.sort((a, b) => (b.effectiveFrom > a.effectiveFrom ? 1 : -1));
    return rows[0] ? rows[0].source : 'manual';
  }
  const isLive = (e) => !e.reversalOfId && !S.entries.some(r => r.reversalOfId === e.id);

  function gapRows(run) {
    const end = run.endedAt ? new Date(run.endedAt) : new Date(8.64e15);
    const byDay = {};
    for (const e of S.entries) {
      if (e.siteId !== run.siteId || e.fieldKey !== run.fieldKey || !isLive(e)) continue;
      const t = new Date(e.observedAt);
      if (t < new Date(run.startedAt) || t > end) continue;
      if (e.source !== 'manual' && e.source !== 'device') continue;
      const d = day(t);
      byDay[d] = byDay[d] || { manual: 0, device: 0, hasM: false, hasD: false };
      byDay[d][e.source] += e.value; byDay[d][e.source === 'manual' ? 'hasM' : 'hasD'] = true;
    }
    const tol = approvedThreshold('gap.tolerance_pct', 'red', run.siteId);
    return Object.keys(byDay).sort().map(d => {
      const x = byDay[d];
      const m = x.hasM ? x.manual : null, v = x.hasD ? x.device : null;
      const gap = (m !== null && v !== null) ? v - m : null;
      const pct = (gap !== null && m) ? Math.round(1000 * 100 * gap / m) / 1000 : null;
      const within = (pct === null || !tol) ? null : Math.abs(pct) <= Number(tol.value);
      return { day: d, manualValue: m, deviceValue: v, absGap: gap, gapPct: pct, tolerancePct: tol ? Number(tol.value) : null, withinTolerance: within };
    });
  }

  function newAi(kind, site, extra) {
    const o = Object.assign({ id: uuid(), kind, siteId: site, model: 'mock-model', modelVersion: '0.0', inputs: {}, output: {},
      confidence: 0.5, createdAt: nowIso(), reviewedBy: null, reviewDecision: null }, extra);
    S.ai.push(o); return o;
  }
  const publicAi = (o) => { const { siteId, requestedBy, ...rest } = o; return rest; };

  // ----------------------------------------------------------------- routes
  const routes = [];
  const R = (method, re, fn, opts) => routes.push({ method, re, fn, opts: opts || {} });

  R('GET', /^\/health$/, () => ok(200, { status: 'ok' }), { public: true });

  R('POST', /^\/iot\/devices$/, (c) => {
    const b = c.body || {};
    for (const k of ['siteId', 'code', 'type', 'location', 'protocol']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (!canSite(c.p, b.siteId)) return problem(403, 'Forbidden', 'no rights for this site');
    if (S.devices.some(d => d.code === b.code)) return problem(409, 'Conflict', 'device code already exists');
    const d = { id: uuid(), companyId: uuid(), siteId: b.siteId, areaId: b.areaId || null, code: b.code, type: b.type, location: b.location,
      protocol: b.protocol, calibrationDue: b.calibrationDue || null, status: 'planned' };
    S.devices.push(d); return ok(201, d);
  }, { write: true });
  R('GET', /^\/iot\/devices$/, (c) => {
    const site = c.q.get('siteId');
    if (!site) return problem(422, 'Validation failed', 'siteId is required');
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    return ok(200, { items: S.devices.filter(d => d.siteId === site), nextCursor: null });
  });
  R('GET', /^\/iot\/devices\/([^/]+)$/, (c, id) => {
    const d = S.devices.find(x => x.id === id);
    return deviceVisible(c.p, d) ? ok(200, d) : problem(404, 'Not found', 'device not found');
  });
  R('POST', /^\/iot\/devices\/([^/]+)\/tags$/, (c, id) => {
    const d = S.devices.find(x => x.id === id);
    if (!deviceVisible(c.p, d)) return problem(404, 'Not found', 'device not found');
    const b = c.body || {};
    for (const k of ['code', 'measure', 'uom']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (S.tags.some(t => t.code === b.code)) return problem(409, 'Conflict', 'tag code already exists');
    const t = { id: uuid(), deviceId: id, code: b.code, measure: b.measure, uom: b.uom, mapsToField: b.mapsToField || null, expectedIntervalS: b.expectedIntervalS || null };
    S.tags.push(t); return ok(201, t);
  }, { write: true });

  R('POST', /^\/iot\/readings:batch$/, (c) => {
    const pts = (c.body || {}).points;
    if (!Array.isArray(pts) || pts.length === 0 || pts.length > 500) return problem(422, 'Validation failed', 'points must have 1 to 500 items');
    const out = { accepted: 0, duplicates: 0, rejected: [] };
    for (const p of pts) {
      const t = S.tags.find(x => x.code === p.tag);
      const d = t && S.devices.find(x => x.id === t.deviceId);
      if (!t || !deviceVisible(c.p, d)) { out.rejected.push({ tag: p.tag, ts: p.ts, reason: 'unknown_tag' }); continue; }
      if (typeof p.value !== 'number' || !p.ts) { out.rejected.push({ tag: p.tag, ts: p.ts, reason: 'invalid_point' }); continue; }
      const key = t.id + '|' + new Date(p.ts).toISOString();
      if (S.readings.has(key)) { out.duplicates++; continue; }
      S.readings.set(key, { tagId: t.id, ts: new Date(p.ts).toISOString(), value: p.value, quality: p.quality || 0 });
      out.accepted++;
    }
    return ok(200, out);
  }, { write: true });
  R('GET', /^\/iot\/readings$/, (c) => {
    const tagId = c.q.get('tagId'), from = c.q.get('from'), to = c.q.get('to'), res = c.q.get('resolution') || '1h';
    if (!tagId || !from || !to) return problem(422, 'Validation failed', 'tagId, from, to are required');
    const t = S.tags.find(x => x.id === tagId); const d = t && S.devices.find(x => x.id === t.deviceId);
    if (!deviceVisible(c.p, d)) return problem(403, 'Forbidden', 'no rights for this tag');
    const rows = [...S.readings.values()].filter(r => r.tagId === tagId && r.quality === 0 && r.ts >= new Date(from).toISOString() && r.ts <= new Date(to).toISOString())
      .sort((a, b) => (a.ts > b.ts ? 1 : -1));
    if (res === 'raw') return ok(200, { tagId, resolution: res, points: rows.map(r => ({ ts: r.ts, avg: r.value, min: r.value, max: r.value, last: r.value, n: 1 })) });
    const step = res === '1d' ? DAY : 3600000, g = new Map();
    for (const r of rows) { const b = Math.floor(new Date(r.ts) / step) * step; (g.get(b) || g.set(b, []).get(b)).push(r.value); }
    return ok(200, { tagId, resolution: res, points: [...g.entries()].map(([b, v]) => ({ ts: new Date(b).toISOString(), avg: v.reduce((a, x) => a + x, 0) / v.length, min: Math.min(...v), max: Math.max(...v), last: v[v.length - 1], n: v.length })) });
  });

  const alarmOut = (a) => ({ id: a.id, type: a.type, ruleKey: a.ruleKey, severity: a.severity, tagId: a.tagId || null, scopeRef: a.scopeRef || null,
    raisedAt: a.raisedAt, clearedAt: a.clearedAt || null, raisedBy: a.raisedBy, aiOutputId: a.aiOutputId || null, detail: {} });
  R('GET', /^\/iot\/alarms$/, (c) => {
    const site = c.q.get('siteId'), st = c.q.get('state') || 'open';
    if (!site) return problem(422, 'Validation failed', 'siteId is required');
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    const items = S.alarms.filter(a => a.siteId === site && (st === 'all' || (st === 'open') === !a.clearedAt)).map(alarmOut);
    return ok(200, { items, nextCursor: null });
  });
  R('POST', /^\/iot\/alarms\/([^/]+)\/acknowledge$/, (c, id) => {
    const a = S.alarms.find(x => x.id === id);
    if (!a || !canSite(c.p, a.siteId)) return problem(404, 'Not found', 'alarm not found');
    a.ackBy = c.p.user; return ok(200, alarmOut(a));
  }, { write: true });
  R('POST', /^\/iot\/alarms\/([^/]+)\/clear$/, (c, id) => {
    const a = S.alarms.find(x => x.id === id);
    if (!a || !canSite(c.p, a.siteId)) return problem(404, 'Not found', 'alarm not found');
    if (!c.body || typeof c.body.note !== 'string' || c.body.note.length < 3) return problem(422, 'Validation failed', 'note (min 3) is required');
    if (a.clearedAt) return problem(409, 'Conflict', 'already cleared');
    a.clearedAt = nowIso(); return ok(200, alarmOut(a));
  }, { write: true });

  const entryOut = (e) => ({ id: e.id, fieldKey: e.fieldKey, siteId: e.siteId, observedAt: e.observedAt, value: e.value, uom: e.uom,
    source: e.source, isShadow: e.isShadow, reversalOfId: e.reversalOfId || null });
  R('POST', /^\/iot\/fields\/([^/]+)\/entries$/, (c, field) => {
    const b = c.body || {};
    for (const k of ['siteId', 'observedAt', 'uom', 'source']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (typeof b.value !== 'number') return problem(422, 'Validation failed', 'value must be a number');
    if (!['manual', 'device', 'calculated', 'import'].includes(b.source)) return problem(422, 'Validation failed', 'invalid source');
    if (!canSite(c.p, b.siteId)) return problem(403, 'Forbidden', 'no rights for this site');
    const inForce = sourceInForce(b.siteId, field, b.observedAt);
    const par = S.runs.some(r => r.siteId === b.siteId && r.fieldKey === field && r.status === 'open' && new Date(b.observedAt) >= new Date(r.startedAt));
    let shadow = false;
    if (b.source === inForce) shadow = false;
    else if (par && (b.source === 'manual' || b.source === 'device')) shadow = true;
    else return problem(409, 'Source not allowed', `field ${field} is ${inForce}-fed; ${b.source} entry refused`);
    const e = { id: uuid(), fieldKey: field, siteId: b.siteId, observedAt: new Date(b.observedAt).toISOString(), value: b.value, uom: b.uom,
      source: b.source, isShadow: shadow, reversalOfId: null, enteredBy: c.p.user };
    S.entries.push(e); return ok(201, entryOut(e));
  }, { write: true });
  R('GET', /^\/iot\/fields\/([^/]+)\/entries$/, (c, field) => {
    const site = c.q.get('siteId'); const eff = c.q.get('effective') !== 'false';
    if (!site) return problem(422, 'Validation failed', 'siteId is required');
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    return ok(200, S.entries.filter(e => e.siteId === site && e.fieldKey === field && isLive(e) && (!eff || !e.isShadow)).map(entryOut));
  });
  R('POST', /^\/iot\/field-entries\/([^/]+)\/reversal$/, (c, id) => {
    const e = S.entries.find(x => x.id === id);
    if (!e || !canSite(c.p, e.siteId)) return problem(404, 'Not found', 'entry not found');
    if (!c.body || typeof c.body.reason !== 'string' || c.body.reason.length < 5) return problem(422, 'Validation failed', 'reason (min 5) is required');
    if (e.reversalOfId) return problem(409, 'Conflict', 'a reversal cannot be reversed');
    if (S.entries.some(r => r.reversalOfId === id)) return problem(409, 'Conflict', 'entry already reversed');
    const r = Object.assign({}, e, { id: uuid(), value: -e.value, reversalOfId: id, enteredBy: c.p.user });
    S.entries.push(r); return ok(201, entryOut(r));
  }, { write: true });

  const srcOut = (s) => ({ id: s.id, siteId: s.siteId, fieldKey: s.fieldKey, source: s.source, tagId: s.tagId || null,
    effectiveFrom: s.effectiveFrom, requestedBy: s.requestedBy, approvedBy: s.approvedBy || null });
  R('GET', /^\/iot\/fields\/([^/]+)\/source$/, (c, field) => {
    const site = c.q.get('siteId'); const at = c.q.get('at') || nowIso();
    if (!site) return problem(422, 'Validation failed', 'siteId is required');
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    const rows = S.sources.filter(s => s.siteId === site && s.fieldKey === field && s.approvedBy && new Date(s.effectiveFrom) <= new Date(at))
      .sort((a, b) => (b.effectiveFrom > a.effectiveFrom ? 1 : -1));
    return ok(200, rows[0] ? srcOut(rows[0]) : { siteId: site, fieldKey: field, source: 'manual', tagId: null });
  });
  R('POST', /^\/iot\/fields\/([^/]+)\/source$/, (c, field) => {
    const b = c.body || {};
    for (const k of ['siteId', 'source', 'effectiveFrom']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (b.source === 'device' && !b.tagId) return problem(422, 'Validation failed', 'tagId is required for device');
    if (!canSite(c.p, b.siteId)) return problem(403, 'Forbidden', 'no rights for this site');
    const s = { id: uuid(), siteId: b.siteId, fieldKey: field, source: b.source, tagId: b.tagId || null, effectiveFrom: new Date(b.effectiveFrom).toISOString(), requestedBy: c.p.user, approvedBy: null };
    S.sources.push(s); return ok(201, srcOut(s));
  }, { write: true });
  R('POST', /^\/iot\/field-sources\/([^/]+)\/approve$/, (c, id) => {
    const s = S.sources.find(x => x.id === id);
    if (!s || !canSite(c.p, s.siteId)) return problem(404, 'Not found', 'switch not found');
    if (s.approvedBy) return problem(409, 'Conflict', 'already approved');
    if (s.requestedBy === c.p.user) return problem(403, 'Forbidden', 'maker cannot approve own request');
    s.approvedBy = c.p.user; return ok(200, srcOut(s));
  }, { write: true });

  const runOut = (r) => ({ id: r.id, fieldKey: r.fieldKey, status: r.status, decision: r.decision || null, startedAt: r.startedAt, plannedEnd: r.plannedEnd });
  R('POST', /^\/iot\/parallel-runs$/, (c) => {
    const b = c.body || {};
    for (const k of ['siteId', 'fieldKey', 'tagId', 'startedAt', 'plannedEnd']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (!canSite(c.p, b.siteId)) return problem(403, 'Forbidden', 'no rights for this site');
    const days = (new Date(b.plannedEnd) - new Date(b.startedAt)) / DAY;
    if (!(days >= 28 && days <= 56)) return problem(422, 'Validation failed', 'a parallel run lasts 28 to 56 days');
    if (S.runs.some(r => r.siteId === b.siteId && r.fieldKey === b.fieldKey && r.status === 'open')) return problem(409, 'Conflict', 'a run is already open for this field');
    const r = { id: uuid(), siteId: b.siteId, fieldKey: b.fieldKey, tagId: b.tagId, startedAt: new Date(b.startedAt).toISOString(),
      plannedEnd: new Date(b.plannedEnd).toISOString(), status: 'open', decision: null, openedBy: c.p.user, endedAt: null };
    S.runs.push(r); return ok(201, runOut(r));
  }, { write: true });
  R('GET', /^\/iot\/parallel-runs\/([^/]+)\/gap-report$/, (c, id) => {
    const r = S.runs.find(x => x.id === id);
    if (!r || !canSite(c.p, r.siteId)) return problem(404, 'Not found', 'run not found');
    return ok(200, { runId: r.id, rows: gapRows(r) });
  });
  R('POST', /^\/iot\/parallel-runs\/([^/]+)\/close$/, (c, id) => {
    const r = S.runs.find(x => x.id === id);
    if (!r || !canSite(c.p, r.siteId)) return problem(404, 'Not found', 'run not found');
    const dcs = (c.body || {}).decision;
    if (!['cutover', 'extend', 'abandon'].includes(dcs)) return problem(422, 'Validation failed', 'decision must be cutover, extend or abandon');
    if (r.status !== 'open') return problem(409, 'Conflict', 'run already closed');
    if (r.openedBy === c.p.user) return problem(403, 'Forbidden', 'the person who opened the run cannot close it');
    if (dcs === 'cutover') {
      const today = Date.parse(day(Date.now()));
      const rows = gapRows(r).filter(x => Date.parse(x.day) >= today - 28 * DAY && Date.parse(x.day) < today);
      if (rows.length !== 28 || !rows.every(x => x.withinTolerance === true)) return problem(409, 'Cutover refused', 'the last 28 days are not all within tolerance');
    }
    r.status = 'closed'; r.decision = dcs; r.endedAt = nowIso(); return ok(200, runOut(r));
  }, { write: true });

  R('POST', /^\/iot\/overrides$/, (c) => {
    const b = c.body || {};
    for (const k of ['siteId', 'subjectTable', 'subjectId', 'supervisorId']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (typeof b.reason !== 'string' || b.reason.trim().length < 5) return problem(422, 'Validation failed', 'reason (min 5) is required');
    if (typeof b.photoRef !== 'string' || !b.photoRef.trim()) return problem(422, 'Validation failed', 'photoRef is required');
    if (!canSite(c.p, b.siteId)) return problem(403, 'Forbidden', 'no rights for this site');
    if (b.supervisorId === c.p.user) return problem(403, 'Forbidden', 'supervisor must differ from the requester');
    const o = { id: uuid(), requestedBy: c.p.user, ...b }; S.overrides.push(o); return ok(201, { id: o.id });
  }, { write: true });

  const thrOut = (t) => ({ id: t.id, ruleKey: t.ruleKey, level: t.level, scopeType: t.scopeType, scopeRef: t.scopeRef || null, comparator: t.comparator,
    value: t.value, value2: t.value2 === undefined ? null : t.value2, uom: t.uom || null, effectiveFrom: t.effectiveFrom, status: t.status, makerId: t.makerId, checkerId: t.checkerId || null });
  R('GET', /^\/iot\/thresholds$/, (c) => {
    const rk = c.q.get('ruleKey'), st = c.q.get('status');
    return ok(200, S.thresholds.filter(t => (!rk || t.ruleKey === rk) && (!st || t.status === st)
      && (!t.siteId || canSite(c.p, t.siteId))).map(thrOut));
  });
  R('POST', /^\/iot\/thresholds$/, (c) => {
    const b = c.body || {};
    for (const k of ['ruleKey', 'level', 'scopeType', 'comparator', 'effectiveFrom']) if (!b[k]) return problem(422, 'Validation failed', `${k} is required`);
    if (typeof b.value !== 'number') return problem(422, 'Validation failed', 'value must be a number');
    if (!['amber', 'red'].includes(b.level)) return problem(422, 'Validation failed', 'level must be amber or red');
    if (b.siteId && !canSite(c.p, b.siteId)) return problem(403, 'Forbidden', 'no rights for this site');
    const t = Object.assign({ id: uuid(), status: 'pending', makerId: c.p.user, checkerId: null }, b, { effectiveFrom: new Date(b.effectiveFrom).toISOString() });
    S.thresholds.push(t); return ok(201, thrOut(t));
  }, { write: true });
  R('POST', /^\/iot\/thresholds\/([^/]+)\/decision$/, (c, id) => {
    const t = S.thresholds.find(x => x.id === id);
    if (!t) return problem(404, 'Not found', 'threshold not found');
    const d = (c.body || {}).decision;
    if (!['approved', 'rejected'].includes(d)) return problem(422, 'Validation failed', 'decision must be approved or rejected');
    if (t.makerId === c.p.user) return problem(403, 'Forbidden', 'maker cannot decide own threshold');
    if (t.status !== 'pending') return problem(409, 'Conflict', 'threshold already decided');
    t.status = d; t.checkerId = c.p.user; return ok(200, thrOut(t));
  }, { write: true });

  R('GET', /^\/ai\/days-of-cover$/, (c) => {
    const site = c.q.get('siteId'), item = c.q.get('item');
    if (!site) return problem(422, 'Validation failed', 'siteId is required');
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    const red = approvedThreshold('stock.days_of_cover', 'red', site), amber = approvedThreshold('stock.days_of_cover', 'amber', site);
    return ok(200, S.stock.filter(s => s.siteId === site && (!item || s.item === item)).map(s => {
      const days = s.dailyUse > 0 ? s.onHand / s.dailyUse : null;
      let rag = null;
      if (days !== null && red && amber) rag = days < Number(red.value) ? 'red' : days < Number(amber.value) ? 'amber' : 'green';
      const o = newAi('days_of_cover', site, { model: 'dac-trailing-mean', modelVersion: '1.0', inputs: { onHand: s.onHand, dailyUse: s.dailyUse }, output: { days, rag }, confidence: rag ? 0.8 : 0 });
      return { item: s.item, siteId: site, onHand: s.onHand, uom: s.uom, dailyUse: s.dailyUse, daysOfCover: days === null ? 0 : days, rag, confidence: o.confidence, aiOutputId: o.id };
    }));
  });
  R('GET', /^\/ai\/outputs\/([^/]+)$/, (c, id) => {
    const o = S.ai.find(x => x.id === id);
    return o && canSite(c.p, o.siteId) ? ok(200, publicAi(o)) : problem(404, 'Not found', 'output not found');
  });
  R('POST', /^\/ai\/outputs\/([^/]+)\/review$/, (c, id) => {
    const o = S.ai.find(x => x.id === id);
    if (!o || !canSite(c.p, o.siteId)) return problem(404, 'Not found', 'output not found');
    const d = (c.body || {}).decision;
    if (!['accepted', 'rejected', 'needs_info'].includes(d)) return problem(422, 'Validation failed', 'invalid decision');
    if (o.reviewedBy) return problem(409, 'Conflict', 'already reviewed');
    o.reviewedBy = c.p.user; o.reviewDecision = d; return ok(200, publicAi(o));
  }, { write: true });
  R('GET', /^\/ai\/draft-workrequests$/, (c) => {
    const site = c.q.get('siteId');
    if (!site) return problem(422, 'Validation failed', 'siteId is required');
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    return ok(200, []);
  });
  R('POST', /^\/ai\/assistant\/query$/, (c) => {
    const b = c.body || {};
    if (typeof b.question !== 'string' || !b.question || b.question.length > 1000) return problem(422, 'Validation failed', 'question (1 to 1000 chars) is required');
    const site = b.siteId || c.p.sites[0];
    if (!canSite(c.p, site)) return problem(403, 'Forbidden', 'no rights for this site');
    const wants = /\b(delete|edit|update|change|post|approve)\b/i.test(b.question);
    const o = newAi('assistant_answer', site, { requestedBy: c.p.user, model: 'mock-assistant', inputs: { question: b.question } });
    return ok(200, { answer: wants ? 'I am read-only: I cannot change records. I can show the data instead.' : 'Mock answer based on the reporting views.',
      sources: [{ view: 'v_readings_1h', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }], confidence: 0.5, aiOutputId: o.id });
  }, { write: true });

  R('GET', /^\/sync\/outbox$/, (c) => ok(200, { siteId: c.p.sites[0] || null, unpublished: 0, oldestUnpublishedAgeS: 0, cloudLagS: 0 }));

  // test-only helpers (mock only)
  R('POST', /^\/__test\/alarms$/, (c) => { const a = Object.assign({ id: uuid(), raisedAt: nowIso(), raisedBy: 'rule', clearedAt: null }, c.body); S.alarms.push(a); return ok(201, { id: a.id }); }, { test: true });
  R('POST', /^\/__test\/stock$/, (c) => { S.stock.push(c.body); return ok(201, {}); }, { test: true });
  R('GET', /^\/__test\/state-hash$/, () => {
    const snap = JSON.stringify([S.devices, S.tags, [...S.readings.values()], S.alarms, S.entries, S.sources, S.runs, S.thresholds, S.overrides]);
    return ok(200, { hash: crypto.createHash('sha256').update(snap).digest('hex') });
  }, { test: true });

  // ----------------------------------------------------------------- server
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://x');
      const path = url.pathname.replace(/^\/api\/v1/, '');
      const corr = req.headers['x-correlation-id'] || uuid();
      const lang = ['fr', 'en', 'sw'].includes(req.headers['accept-language']) ? req.headers['accept-language'] : 'fr';
      const send = (r) => {
        res.writeHead(r.status, { 'content-type': r.status >= 400 ? 'application/problem+json' : 'application/json',
          'x-correlation-id': corr, 'content-language': lang });
        res.end(JSON.stringify(r.body));
      };
      const route = routes.find(r => r.method === req.method && r.re.test(path));
      if (!route) return send(problem(404, 'Not found', 'no such route'));
      const m = route.re.exec(path).slice(1);
      let p = null;
      if (!route.opts.public && !route.opts.test) {
        p = principal(req);
        if (!p) return send(problem(401, 'Unauthorized', 'missing or invalid token'));
      }
      let body = null;
      if (raw) { try { body = JSON.parse(raw); } catch (e) { return send(problem(422, 'Validation failed', 'invalid JSON')); } }
      const ctx = { p, q: url.searchParams, body };
      if (route.opts.write) {
        const key = req.headers['idempotency-key'];
        if (!key || key.length < 8 || key.length > 128) return send(problem(422, 'Validation failed', 'Idempotency-Key header (8 to 128 chars) is required'));
        const scope = req.method + ' ' + path + ' ' + p.user;
        const hash = crypto.createHash('sha256').update(raw).digest('hex');
        const prev = S.idem.get(scope + '|' + key);
        if (prev) return prev.hash === hash ? send(prev.resp) : send(problem(422, 'Idempotency conflict', 'same key used with a different body'));
        const resp = route.fn(ctx, ...m);
        S.idem.set(scope + '|' + key, { hash, resp });
        return send(resp);
      }
      send(route.fn(ctx, ...m));
    });
  });
  return server;
}

module.exports = { createMock };
if (require.main === module) {
  const port = Number(process.env.PORT || 4010);
  createMock().listen(port, () => console.log(`MOCK MineOS IoT/AI API on http://127.0.0.1:${port}/api/v1`));
}
