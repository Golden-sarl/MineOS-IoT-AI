'use strict';
const crypto = require('crypto');

// Test identities. Mock tokens are "u=<uuid>;s=<site,site>". For a real service set TOKENS_JSON, e.g.
//   {"alice":{"token":"<jwt>","user":"<uuid>"},"bob":{...},"carol":{...}}  and SITE_A / SITE_B.
const SITE_A = process.env.SITE_A || 'aaaaaaaa-0000-4000-8000-00000000000a';
const SITE_B = process.env.SITE_B || 'bbbbbbbb-0000-4000-8000-00000000000b';
const USERS = {
  alice: { user: '11111111-0000-4000-8000-000000000001', sites: [SITE_A] },          // maker / operator
  bob: { user: '22222222-0000-4000-8000-000000000002', sites: [SITE_A] },            // checker / supervisor
  carol: { user: '33333333-0000-4000-8000-000000000003', sites: [SITE_B] },          // other site
  nobody: { user: '44444444-0000-4000-8000-000000000004', sites: [] },               // no rights
};
const real = process.env.TOKENS_JSON ? JSON.parse(process.env.TOKENS_JSON) : null;
const id = (name) => (real ? real[name].user : USERS[name].user);
const token = (name) => (real ? real[name].token : `u=${USERS[name].user};s=${USERS[name].sites.join(',')}`);

function client(base) {
  async function call(method, path, { as, body, key, headers = {}, auth = true } = {}) {
    const h = { 'content-type': 'application/json', ...headers };
    if (as && auth) h.authorization = `Bearer ${token(as)}`;
    if (method === 'POST' && key !== null) h['idempotency-key'] = key || crypto.randomUUID();
    const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = { _raw: text }; }
    return { status: res.status, headers: res.headers, json };
  }
  return {
    get: (p, o) => call('GET', p, o),
    post: (p, o) => call('POST', p, o),
    call,
  };
}
module.exports = { client, SITE_A, SITE_B, id, token };
