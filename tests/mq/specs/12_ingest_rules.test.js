'use strict';
// Contract rules from mqtt/topic-map.md (topic grammar, payloads) and nats/subjects.md (domain.entity.action); no broker needed.
const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseTopic, isValidSubject, validateMessage, ulid } = require('../lib/ingest-rules');

const ROOT = path.join(__dirname, '..', '..', '..');
const T = 'mineos/v1/co/site-a/a1/dev-wb1/telemetry';
const ok = (obj, topic = T) => validateMessage(topic, JSON.stringify(obj), { seen: new Set(), knownTags: null });

describe('topic grammar', () => {
  it('accepts the documented shape and extracts the segments', () => {
    assert.deepStrictEqual(parseTopic('mineos/v1/co/site-a/a1/dev-wb1/telemetry/dsl-t01-level'),
      { company: 'co', site: 'site-a', area: 'a1', device: 'dev-wb1', kind: 'telemetry', tag: 'dsl-t01-level' });
    assert.ok(parseTopic('mineos/v1/co/site-a/a1/dev-wb1/status'));
  });
  it('rejects wildcards, wrong version, upper case, spaces, unknown kinds, wrong depth', () => {
    for (const t of ['mineos/v1/co/site-a/+/dev-wb1/telemetry', 'mineos/v1/co/site-a/a1/dev-wb1/#', 'mineos/v2/co/site-a/a1/dev-wb1/telemetry',
      'mineos/v1/Co/site-a/a1/dev-wb1/telemetry', 'mineos/v1/co/site a/a1/dev-wb1/telemetry', 'mineos/v1/co/site-a/a1/dev-wb1/video',
      'mineos/v1/co/site-a/dev-wb1/telemetry']) assert.strictEqual(parseTopic(t), null, t);
  });
});

describe('telemetry and event payload rules', () => {
  const good = () => ({ v: 1, msg_id: ulid(), points: [{ tag: 'a', ts: '2026-12-02T06:15:00.000Z', value: 1.5, q: 0 }] });
  it('accepts a valid batch', () => assert.strictEqual(ok(good()).ok, true));
  it('msg_id must be a ULID (26 chars Crockford) and present', () => {
    assert.strictEqual(ok({ ...good(), msg_id: undefined }).reason, 'missing_msg_id');
    assert.strictEqual(ok({ ...good(), msg_id: 'abc' }).reason, 'bad_msg_id');
    assert.strictEqual(ok({ ...good(), msg_id: ulid().toLowerCase() }).reason, 'bad_msg_id');
  });
  it('an unknown schema version goes to the dead-letter topic, never silently accepted', () => assert.strictEqual(ok({ ...good(), v: 2 }).reason, 'unknown_version'));
  it('at most 500 points per batch; at least one', () => {
    const p = good().points[0];
    assert.strictEqual(ok({ ...good(), points: [] }).reason, 'bad_points');
    assert.strictEqual(ok({ ...good(), points: Array(500).fill(p) }).ok, true);
    assert.strictEqual(ok({ ...good(), points: Array(501).fill(p) }).reason, 'bad_points');
  });
  it('timestamps are UTC with Z; quality is 0, 1 or 2; value is a finite number', () => {
    const base = good();
    assert.strictEqual(ok({ ...base, points: [{ ...base.points[0], ts: '2026-12-02T06:15:00+02:00' }] }).reason, 'bad_ts');
    assert.strictEqual(ok({ ...base, points: [{ ...base.points[0], ts: '2026-12-02 06:15:00' }] }).reason, 'bad_ts');
    assert.strictEqual(ok({ ...base, points: [{ ...base.points[0], q: 3 }] }).reason, 'bad_quality');
    assert.strictEqual(ok({ ...base, points: [{ ...base.points[0], value: 'x' }] }).reason, 'bad_point_fields');
    assert.strictEqual(ok({ ...base, points: [{ ...base.points[0], value: null }] }).reason, 'bad_point_fields');
  });
  it('a repeated msg_id is a duplicate (acknowledged, not processed again)', () => {
    const st = { seen: new Set(), knownTags: null }; const m = JSON.stringify(good());
    assert.strictEqual(validateMessage(T, m, st).duplicate, undefined);
    assert.strictEqual(validateMessage(T, m, st).duplicate, true);
  });
  it('an event needs a domain.entity.action name, a UTC time and data', () => {
    const topic = 'mineos/v1/co/site-a/a1/dev-wb1/event';
    const e = { v: 1, msg_id: ulid(), event: 'weighbridge.ticket.captured', ts: '2026-12-02T06:17:41.120Z', data: { ticket_no: 'WB1-000123' } };
    assert.strictEqual(ok(e, topic).ok, true);
    assert.strictEqual(ok({ ...e, msg_id: ulid(), event: 'weighbridge.ticket' }, topic).reason, 'bad_event_name');
    assert.strictEqual(ok({ ...e, msg_id: ulid(), event: 'Weighbridge.Ticket.Captured' }, topic).reason, 'bad_event_name');
    assert.strictEqual(ok({ ...e, msg_id: ulid(), data: null }, topic).reason, 'bad_event_data');
  });
  it('cmd on a device topic is not an accepted ingest kind', () => {
    assert.strictEqual(ok({ v: 1, msg_id: ulid() }, 'mineos/v1/co/site-a/a1/dev-wb1/cmd').reason, 'unsupported_kind');
  });
});

describe('the documents agree with each other (nats/subjects.md, nats/streams.json, topic-map.md)', () => {
  const subjectsMd = fs.readFileSync(path.join(ROOT, 'nats', 'subjects.md'), 'utf8');
  const streams = JSON.parse(fs.readFileSync(path.join(ROOT, 'nats', 'streams.json'), 'utf8'));
  const edgeSubjects = streams.streams.find((s) => s.name === 'EDGE').subjects;
  const covered = (subj) => edgeSubjects.some((f) => (f.endsWith('.>') ? subj.startsWith(f.slice(0, -1)) : f === subj));

  // catalogue table rows: | `subject` or `a` / `b` | ...
  const catalogue = [];
  const section = subjectsMd.split('## 3. Subject catalogue')[1].split('## 4.')[0];
  for (const line of section.split('\n').filter((l) => /^\|\s*`/.test(l))) {
    const cell = line.split('|')[1];
    for (const m of cell.matchAll(/`([^`]+)`/g)) catalogue.push(m[1]);
  }

  it('the catalogue lists subjects and every one is domain.entity.action', () => {
    assert.ok(catalogue.length >= 30, `found ${catalogue.length}`);
    const bad = catalogue.filter((s) => !isValidSubject(s));
    assert.deepStrictEqual(bad, []);
  });
  it('every catalogue subject is captured by the EDGE stream', () => {
    assert.deepStrictEqual(catalogue.filter((s) => !covered(s)), []);
  });
  it('every consumer filter is a subject or wildcard that exists in the EDGE stream', () => {
    for (const c of streams.consumers) for (const f of c.filter_subjects) {
      const domainOk = edgeSubjects.some((e) => e.endsWith('.>') && (f.startsWith(e.slice(0, -1)) || f === e.slice(0, -2) + '.>'));
      assert.ok(domainOk, `${c.durable}: filter ${f} not covered by EDGE subjects`);
    }
  });
  it('the DLQ subject is also domain.entity.action', () => assert.ok(isValidSubject('dlq.message.failed')));
  it('topic-map.md names the same payload rules the validator enforces (500 points, ULID, UTC, 256 KB)', () => {
    const md = fs.readFileSync(path.join(ROOT, 'mqtt', 'topic-map.md'), 'utf8');
    for (const s of ['max 500 points', 'ULID', 'UTC', 'max payload 256 KB']) assert.ok(md.includes(s), `topic-map.md should mention: ${s}`);
  });
});
