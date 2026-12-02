'use strict';
// Starts and stops REAL brokers (Mosquitto, nats-server) inside Ubuntu WSL from the Windows test runner.
// Ports are test-only (MQTT 18883, NATS 14222 edge / 14223 hub / 17422 leaf) so nothing already running is touched.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RUN = path.join(ROOT, '.run');
const PKI = path.join(RUN, 'pki');
const DISTRO = process.env.WSL_DISTRO || 'Ubuntu';
const isWin = process.platform === 'win32';

// D:\x\y -> /mnt/d/x/y (on Linux/WSL itself paths are used as they are)
const toLinux = (p) => (isWin ? p.replace(/^([A-Za-z]):/, (m, d) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, '/') : p);
const wslArgs = (args) => (isWin ? ['-d', DISTRO, '-u', process.env.WSL_USER || 'pawan', '--', ...args] : args);
const cmd = isWin ? 'wsl' : 'bash';
const wrap = (args) => (isWin ? wslArgs(['bash', ...args]) : args);

function run(args) {
  const r = spawnSync(isWin ? 'wsl' : 'bash', wrap(args), { encoding: 'utf8' });
  return r;
}

function waitPort(port, host = '127.0.0.1', timeoutMs = 15000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const s = net.connect(port, host);
      s.once('connect', () => { s.destroy(); resolve(); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > timeoutMs) reject(new Error(`port ${port} did not open in ${timeoutMs} ms`));
        else setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}
function waitPortClosed(port, host = '127.0.0.1', timeoutMs = 10000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const s = net.connect(port, host);
      s.once('connect', () => { s.destroy(); if (Date.now() - t0 > timeoutMs) reject(new Error(`port ${port} still open`)); else setTimeout(attempt, 200); });
      s.once('error', () => { s.destroy(); resolve(); });
    };
    attempt();
  });
}

function pkill(marker) {
  spawnSync(isWin ? 'wsl' : 'bash', isWin ? wslArgs(['pkill', '-f', marker]) : ['-c', `pkill -f '${marker}' || true`], { encoding: 'utf8' });
}

const procs = new Map();
function startForeground(key, scriptName, args) {
  const script = toLinux(path.join(ROOT, 'scripts', scriptName));
  const p = spawn(cmd, wrap([script, ...args]), { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  p.stdout.on('data', (d) => { log += d; });
  p.stderr.on('data', (d) => { log += d; });
  p.getLog = () => log;
  procs.set(key, p);
  return p;
}

function ensurePki() {
  if (fs.existsSync(path.join(PKI, 'ca.crt'))) return;
  fs.mkdirSync(RUN, { recursive: true });
  const tmp = '/tmp/mineos-mq/pki';
  let r = run([toLinux(path.join(ROOT, 'scripts', 'gen-pki.sh')), tmp]);
  if (r.status !== 0) throw new Error('gen-pki failed: ' + r.stderr + r.stdout);
  fs.mkdirSync(PKI, { recursive: true });
  r = isWin ? spawnSync('wsl', wslArgs(['bash', toLinux(path.join(ROOT, 'scripts', 'copy-pki.sh')), tmp, toLinux(PKI)]), { encoding: 'utf8' }) : spawnSync('cp', ['-r', `${tmp}/.`, PKI]);
  if (r.status !== 0) throw new Error('copy pki failed: ' + r.stderr);
}

async function startMosquitto() {
  ensurePki();
  pkill('mineos-mq/mosq');
  await waitPortClosed(18883).catch(() => {});
  const p = startForeground('mosq', 'start-mosquitto.sh', [toLinux(path.join(ROOT, 'conf')), toLinux(PKI)]);
  await waitPort(18883);
  return p;
}
async function stopMosquitto() { pkill('mineos-mq/mosq'); await waitPortClosed(18883).catch(() => {}); }

async function startNats(name, { keep = false } = {}) {
  const port = name === 'hub' ? 14223 : 14222;
  const p = startForeground('nats-' + name, 'start-nats.sh', [name, toLinux(path.join(ROOT, 'conf', `nats-${name}.conf`)), keep ? 'keep' : '']);
  await waitPort(port);
  return p;
}
async function stopNats(name) {
  pkill(`mineos-nats/${name}.conf`);
  await waitPortClosed(name === 'hub' ? 14223 : 14222).catch(() => {});
}

const pki = (f) => fs.readFileSync(path.join(PKI, f));
module.exports = { startMosquitto, stopMosquitto, startNats, stopNats, pki, ROOT, PKI };
