'use strict';
const mqtt = require('mqtt');
const { pki } = require('./brokers');

const URL = 'mqtts://127.0.0.1:18883';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Connect with a client certificate (CN = identity). Options override anything, e.g. { clientId } or { cert: ..., key: ... }.
async function connect(name, opts = {}) {
  const o = {
    clientId: name, protocolVersion: 5, reconnectPeriod: 0, connectTimeout: 5000, rejectUnauthorized: true, servername: 'localhost',
    ca: pki('ca.crt'), cert: pki(`${name}.crt`), key: pki(`${name}.key`), ...opts,
  };
  const c = await mqtt.connectAsync(URL, o);
  c.on('error', () => {});
  return c;
}

// Resolves { ok: client } when connected; { refused: reason } when the broker or TLS layer says no (or nothing answers in 5 s).
function tryConnect(name, opts = {}, url = URL) {
  const o = {
    clientId: name, protocolVersion: 5, reconnectPeriod: 0, connectTimeout: 4000, rejectUnauthorized: true, servername: 'localhost',
    ca: pki('ca.crt'), ...opts,
  };
  return new Promise((resolve) => {
    const c = mqtt.connect(url, o);
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); if (r.refused) c.end(true); resolve(r); };
    const timer = setTimeout(() => finish({ refused: 'timeout' }), 5000);
    c.on('connect', () => { c.on('error', () => {}); finish({ ok: c }); });
    c.on('error', (e) => finish({ refused: e.code || e.message }));
    c.on('close', () => finish({ refused: 'closed' }));
  });
}

// Collect messages for a filter. Returns { messages, granted }.
async function collect(client, filter, opts = { qos: 1 }) {
  const messages = [];
  client.on('message', (topic, payload, packet) => messages.push({ topic, payload: payload.toString(), retain: packet.retain }));
  const granted = await client.subscribeAsync(filter, opts);
  return { messages, granted };
}

// Publish and report what the broker said. In MQTT 5 a denied QoS 1 publish comes back with reason code 135.
async function tryPublish(client, topic, payload, opts = { qos: 1 }) {
  try {
    await client.publishAsync(topic, typeof payload === 'string' ? payload : JSON.stringify(payload), opts);
    return { accepted: true };
  } catch (e) {
    return { accepted: false, code: e.code, message: e.message };
  }
}

async function waitFor(fn, ms = 3000, step = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(step); }
  return fn();
}

const end = (...clients) => Promise.all(clients.filter(Boolean).map((c) => c.endAsync(true).catch(() => {})));
const T = (kind, device, tag = '', { site = 'site-a', area = 'a1' } = {}) => `mineos/v1/co/${site}/${area}/${device}/${kind}${tag ? '/' + tag : ''}`;

module.exports = { connect, tryConnect, collect, tryPublish, waitFor, sleep, end, T, URL };
