'use strict';
// REFERENCE implementation of the payload and topic rules written in mqtt/topic-map.md and nats/subjects.md.
// The real edge ingest service must behave the same way; these tests define the contract it has to meet.

const TOPIC_RE = /^mineos\/v1\/([a-z0-9-]+)\/([a-z0-9-]+)\/([a-z0-9-]+)\/([a-z0-9-]+)\/(telemetry|event|status|cmd|cfg|ack)(?:\/([a-z0-9-]+))?$/;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const UTC_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const SUBJECT_RE = /^[a-z0-9]+\.[a-z0-9]+\.[a-z0-9]+$/;           // domain.entity.action

const parseTopic = (t) => { const m = TOPIC_RE.exec(t); return m ? { company: m[1], site: m[2], area: m[3], device: m[4], kind: m[5], tag: m[6] || null } : null; };
const isValidSubject = (s) => SUBJECT_RE.test(s);

function validTs(ts) { return typeof ts === 'string' && UTC_TS_RE.test(ts) && !Number.isNaN(Date.parse(ts)); }

// Returns { ok: true, kind, items } or { ok: false, reason } (reasons go to mineos/v1/_dlq/{site}/{reason}),
// or { ok: true, duplicate: true } for a message whose msg_id was already accepted (acknowledged, not dead-lettered).
function validateMessage(topic, raw, state = { seen: new Set(), knownTags: null }) {
  const t = parseTopic(topic);
  if (!t) return { ok: false, reason: 'bad_topic' };
  let p;
  try { p = JSON.parse(raw); } catch (e) { return { ok: false, reason: 'bad_json' }; }
  if (!p || typeof p !== 'object' || p.v !== 1) return { ok: false, reason: 'unknown_version' };

  if (t.kind === 'status') return { ok: true, kind: 'status', state: p.state };
  if (typeof p.msg_id !== 'string') return { ok: false, reason: 'missing_msg_id' };
  if (!ULID_RE.test(p.msg_id)) return { ok: false, reason: 'bad_msg_id' };

  if (t.kind === 'telemetry') {
    if (!Array.isArray(p.points) || p.points.length === 0 || p.points.length > 500) return { ok: false, reason: 'bad_points' };
    for (const pt of p.points) {
      if (typeof pt.tag !== 'string' || typeof pt.value !== 'number' || !Number.isFinite(pt.value)) return { ok: false, reason: 'bad_point_fields' };
      if (!validTs(pt.ts)) return { ok: false, reason: 'bad_ts' };
      if (pt.q !== undefined && ![0, 1, 2].includes(pt.q)) return { ok: false, reason: 'bad_quality' };
      if (state.knownTags && !state.knownTags.has(pt.tag)) return { ok: false, reason: 'unknown_tag' };
    }
  } else if (t.kind === 'event') {
    if (typeof p.event !== 'string' || !isValidSubject(p.event)) return { ok: false, reason: 'bad_event_name' };
    if (!validTs(p.ts)) return { ok: false, reason: 'bad_ts' };
    if (!p.data || typeof p.data !== 'object') return { ok: false, reason: 'bad_event_data' };
  } else {
    return { ok: false, reason: 'unsupported_kind' };
  }
  if (state.seen.has(p.msg_id)) return { ok: true, duplicate: true, msg_id: p.msg_id };
  state.seen.add(p.msg_id);
  return { ok: true, kind: t.kind, msg_id: p.msg_id, items: p.points || [p.data], site: t.site };
}

const crypto = require('crypto');
function ulid() {                                                   // test helper: valid 26-char Crockford ULID
  const ENC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let t = Date.now(), time = '';
  for (let i = 0; i < 10; i++) { time = ENC[t % 32] + time; t = Math.floor(t / 32); }
  const r = crypto.randomBytes(16);
  let rnd = '';
  for (let i = 0; i < 16; i++) rnd += ENC[r[i] % 32];
  return time + rnd;
}

module.exports = { parseTopic, isValidSubject, validateMessage, ulid, ULID_RE };
