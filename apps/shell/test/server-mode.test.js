// apps/shell/test/server-mode.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLoopbackHost, isPrivateLanIpv4, findLanIpv4, listLanIpv4, readServerMode, setServerMode,
  canToggleServerMode, createServerModeToggle, staleHostNotice,
} from '../src/lib/server-mode.js';
import { createCa, issueServerCert } from '../../../server/lib/kernel/x509-lite.js';

function tmpConfig(initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glmps-server-mode-'));
  const file = path.join(dir, 'config.json');
  if (initial !== undefined) fs.writeFileSync(file, JSON.stringify(initial, null, 2), 'utf8');
  return file;
}

function stateDirWith({ token = 'tok', ips = ['10.10.4.155'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glmps-server-mode-state-'));
  if (token) fs.writeFileSync(path.join(dir, 'access-token'), token);
  if (ips) {
    const ca = createCa({ cn: 'Test CA', days: 30 });
    const leaf = issueServerCert({ caCertPem: ca.certPem, caKeyPem: ca.keyPem, ips, days: 30 });
    fs.mkdirSync(path.join(dir, 'tls'));
    fs.writeFileSync(path.join(dir, 'tls', 'server.pem'), leaf.certPem);
  }
  return dir;
}

const WIFI = { WiFi: [{ address: '10.10.4.155', family: 'IPv4', internal: false }] };
const TLS_CFG = { port: 8123, host: '127.0.0.1', tls: { source: 'home' } };

test('isLoopbackHost and isPrivateLanIpv4 classify addresses', () => {
  assert.equal(isLoopbackHost(undefined), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('10.10.4.155'), false);

  assert.equal(isPrivateLanIpv4('10.10.4.155'), true);
  assert.equal(isPrivateLanIpv4('172.16.0.1'), true);
  assert.equal(isPrivateLanIpv4('192.168.1.10'), true);
  assert.equal(isPrivateLanIpv4('169.254.83.107'), false);
  assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
});

test('findLanIpv4 skips internal and APIPA addresses', () => {
  const ip = findLanIpv4({
    Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    Tailscale: [{ address: '169.254.83.107', family: 'IPv4', internal: false }],
    WiFi: [{ address: '10.10.4.155', family: 'IPv4', internal: false }],
  });
  assert.equal(ip, '10.10.4.155');
  assert.equal(findLanIpv4({ Tailscale: [{ address: '169.254.83.107', family: 'IPv4', internal: false }] }), null);
});

test('readServerMode reflects host, tls and whether the host is on this machine', () => {
  const local = tmpConfig({ port: 8123, host: '127.0.0.1' });
  assert.deepEqual(readServerMode({ configPath: local, interfaces: WIFI }), { enabled: false, host: '127.0.0.1', hasTls: false, hostOnMachine: true });
  assert.equal(staleHostNotice(readServerMode({ configPath: local, interfaces: WIFI })), null);

  const lan = tmpConfig({ port: 8123, host: '10.10.4.117', tls: { source: 'home' } });
  const stale = readServerMode({ configPath: lan, interfaces: WIFI });
  assert.deepEqual(stale, { enabled: true, host: '10.10.4.117', hasTls: true, hostOnMachine: false });
  assert.match(staleHostNotice(stale).body, /10\.10\.4\.117/);
  const present = readServerMode({ configPath: lan, interfaces: { Eth: [{ address: '10.10.4.117', family: 'IPv4', internal: false }] } });
  assert.equal(staleHostNotice(present), null);
});

test('setServerMode toggles off to 127.0.0.1 and calls onRestart', async () => {
  const file = tmpConfig({ port: 8123, host: '10.10.4.117', tls: { source: 'home' } });
  let restarted = 0;
  const res = await setServerMode({ configPath: file, enable: false, onRestart: async () => { restarted++; return { via: 'restart' }; } });
  assert.deepEqual(res, { ok: true, enabled: false, host: '127.0.0.1', restart: { via: 'restart' } });
  assert.equal(restarted, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).host, '127.0.0.1');
});

async function refused(cfg, opts) {
  const file = tmpConfig(cfg);
  let restarted = 0;
  const res = await setServerMode({ configPath: file, enable: true, env: {}, onRestart: async () => { restarted++; }, ...opts });
  assert.equal(res.ok, false);
  assert.equal(restarted, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).host, cfg.host, 'nothing is written on a refusal');
  return res;
}

test('setServerMode refuses without TLS, token, certificate or a LAN address, and writes nothing', async () => {
  assert.equal((await refused({ port: 8123, host: '127.0.0.1' }, { interfaces: WIFI, stateDir: stateDirWith() })).reason, 'no-tls');
  assert.equal((await refused(TLS_CFG, { interfaces: WIFI, stateDir: stateDirWith({ token: null }) })).reason, 'no-access-token');
  assert.equal((await refused(TLS_CFG, { interfaces: WIFI, stateDir: stateDirWith({ token: '  \n' }) })).reason, 'no-access-token');
  assert.equal((await refused(TLS_CFG, { interfaces: WIFI, stateDir: stateDirWith({ ips: null }) })).reason, 'no-server-cert');
  const provided = { ...TLS_CFG, tls: { source: 'provided', certFile: path.join(os.tmpdir(), 'glmps-missing-cert.pem'), keyFile: 'k.pem' } };
  assert.equal((await refused(provided, { interfaces: WIFI, stateDir: stateDirWith() })).reason, 'no-server-cert');
  const loopbackOnly = { Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] };
  assert.equal((await refused(TLS_CFG, { interfaces: loopbackOnly, stateDir: stateDirWith() })).reason, 'no-lan-ip');
});

// The Windows service has its own environment, so a token only the shell's env holds never reaches it.
test('setServerMode ignores GLMPS_ACCESS_TOKEN in the shell env when the shell does not host the kernel', async () => {
  const res = await refused(TLS_CFG, { interfaces: WIFI, stateDir: stateDirWith({ token: null }), env: { GLMPS_ACCESS_TOKEN: 'x' } });
  assert.equal(res.reason, 'no-access-token');
  assert.doesNotMatch(res.error, /GLMPS_ACCESS_TOKEN/);
  const explicit = await refused(TLS_CFG, { interfaces: WIFI, stateDir: stateDirWith({ token: null }), env: { GLMPS_ACCESS_TOKEN: 'x' }, kernelOwned: false });
  assert.equal(explicit.reason, 'no-access-token');
});

test('setServerMode accepts GLMPS_ACCESS_TOKEN in place of the token file when the shell hosts the kernel', async () => {
  const res = await setServerMode({ configPath: tmpConfig(TLS_CFG), enable: true, interfaces: WIFI, stateDir: stateDirWith({ token: null }), env: { GLMPS_ACCESS_TOKEN: 'x' }, kernelOwned: true });
  assert.equal(res.ok, true);
  assert.equal(res.host, '10.10.4.155');
});

test('toggle handler passes whether the shell hosts the kernel at click time', async () => {
  let owned = false;
  const seen = [];
  const toggle = createServerModeToggle({
    configPath: 'c.json', stateDir: 's', env: {}, interfaces: () => WIFI, kernelOwned: () => owned,
    restartKernel: async () => ({ ok: true }), retryNow: () => {}, notify: () => {}, refresh: () => {},
    set: async (opts) => { seen.push(opts.kernelOwned); return { ok: true }; },
  });
  await toggle({ checked: true });
  owned = true;
  await toggle({ checked: true });
  assert.deepEqual(seen, [false, true]);
});

test('setServerMode refuses when the certificate covers none of the LAN addresses', async () => {
  const res = await refused(TLS_CFG, { interfaces: WIFI, stateDir: stateDirWith({ ips: ['10.10.4.117'] }) });
  assert.equal(res.reason, 'cert-not-covering');
  assert.match(res.error, /10\.10\.4\.155/);
});

test('setServerMode picks the address the certificate covers, skipping a vEthernet listed first', async () => {
  const interfaces = {
    'vEthernet (WSL)': [{ address: '172.29.16.1', family: 'IPv4', internal: false }],
    WiFi: [{ address: '10.10.4.155', family: 'IPv4', internal: false }],
  };
  assert.deepEqual(listLanIpv4(interfaces), ['172.29.16.1', '10.10.4.155']);
  const file = tmpConfig(TLS_CFG);
  let restarted = 0;
  const res = await setServerMode({
    configPath: file, enable: true, interfaces, stateDir: stateDirWith(), env: {},
    onRestart: async () => { restarted++; return { via: 'restart' }; },
  });
  assert.deepEqual(res, { ok: true, enabled: true, host: '10.10.4.155', restart: { via: 'restart' } });
  assert.equal(restarted, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).host, '10.10.4.155');
});

test('canToggleServerMode needs a config path and a loopback kernel', () => {
  assert.equal(canToggleServerMode({ configPath: 'c.json', kernelIsLoopback: true }), true);
  assert.equal(canToggleServerMode({ configPath: null, kernelIsLoopback: true }), false);
  assert.equal(canToggleServerMode({ configPath: 'c.json', kernelIsLoopback: false }), false);
});

function harness({ restartOk, cfg = { port: 8123, host: '10.10.4.155', tls: { source: 'home' } } }) {
  const calls = { restart: 0, retry: 0, refresh: 0, notes: [] };
  const toggle = createServerModeToggle({
    configPath: tmpConfig(cfg), stateDir: stateDirWith(), env: {}, interfaces: () => WIFI,
    restartKernel: async () => { calls.restart++; return restartOk ? { ok: true } : { ok: false, message: 'fetch failed' }; },
    retryNow: () => { calls.retry++; },
    notify: (title, body, level) => calls.notes.push({ title, body, level }),
    refresh: () => { calls.refresh++; },
  });
  return { toggle, calls };
}

test('toggle handler: a kernel that answers restarts quietly', async () => {
  const { toggle, calls } = harness({ restartOk: true });
  const res = await toggle({ checked: false });
  assert.equal(res.ok, true);
  assert.deepEqual([calls.restart, calls.retry, calls.refresh, calls.notes.length], [1, 0, 1, 0]);
});

test('toggle handler: switching off with the kernel down asks Windows to start it and says so', async () => {
  const { toggle, calls } = harness({ restartOk: false });
  const res = await toggle({ checked: false });
  assert.equal(res.ok, true);
  assert.equal(calls.retry, 1);
  assert.equal(calls.refresh, 1);
  assert.equal(calls.notes.length, 1);
  assert.match(calls.notes[0].title, /off: kernel was not answering/);
  assert.match(calls.notes[0].body, /127\.0\.0\.1.*fetch failed/);
});

test('toggle handler: a refusal notifies an error and never restarts', async () => {
  const { toggle, calls } = harness({ restartOk: true, cfg: { port: 8123, host: '127.0.0.1' } });
  const res = await toggle({ checked: true });
  assert.equal(res.reason, 'no-tls');
  assert.equal(calls.restart, 0);
  assert.equal(calls.retry, 0);
  assert.equal(calls.refresh, 1);
  assert.deepEqual(calls.notes.map((n) => [n.title, n.level]), [['Could not change Server mode', 'error']]);
});
