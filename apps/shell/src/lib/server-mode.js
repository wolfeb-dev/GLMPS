// apps/shell/src/lib/server-mode.js
// Toggle kernel config.json between standalone (127.0.0.1) and LAN server mode.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function isLoopbackHost(host) {
  if (!host) return true;
  const h = String(host).trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.startsWith('127.');
}

export function isPrivateLanIpv4(addr) {
  if (typeof addr !== 'string') return false;
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function listLanIpv4(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (entry && !entry.internal && (entry.family === 'IPv4' || entry.family === 4) && isPrivateLanIpv4(entry.address)) {
        out.push(entry.address);
      }
    }
  }
  return out;
}

export function findLanIpv4(interfaces = os.networkInterfaces()) {
  return listLanIpv4(interfaces)[0] ?? null;
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function hasTlsConfig(cfg) {
  return Boolean(cfg?.tls && typeof cfg.tls === 'object' && cfg.tls.source);
}

function hostOnMachine(host, interfaces) {
  if (isLoopbackHost(host)) return true;
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) if (entry?.address === host) return true;
  }
  return false;
}

export function readServerMode({ configPath, interfaces = os.networkInterfaces() } = {}) {
  const cfg = readJsonSafe(configPath);
  const host = cfg.host || '127.0.0.1';
  return {
    enabled: !isLoopbackHost(host),
    host,
    hasTls: hasTlsConfig(cfg),
    hostOnMachine: hostOnMachine(host, interfaces),
  };
}

export function canToggleServerMode({ configPath, kernelIsLoopback }) {
  return Boolean(configPath && kernelIsLoopback);
}

// Mirrors the kernel's non-local bind guard (server/server.js): env wins, then the state-dir file.
// The env only counts when the shell hosts the kernel and so hands it that env; the
// Windows service runs with its own environment and would refuse the bind and restart-loop.
function hasAccessToken({ stateDir, env, kernelOwned }) {
  if (kernelOwned && env?.GLMPS_ACCESS_TOKEN) return true;
  if (!stateDir) return false;
  try { return fs.readFileSync(path.join(stateDir, 'access-token'), 'utf8').trim().length > 0; } catch { return false; }
}

// The leaf the private listener will present, per loadServerTls in server/lib/kernel/tls-material.js.
function readServerCert({ tls, stateDir }) {
  const file = tls?.source === 'provided' ? tls.certFile : (stateDir ? path.join(stateDir, 'tls', 'server.pem') : null);
  if (!file) return { file: null, cert: null };
  try { return { file, cert: new crypto.X509Certificate(fs.readFileSync(file, 'utf8')) }; } catch { return { file, cert: null }; }
}

function writeHost(configPath, cfg, host) {
  cfg.host = host;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

export async function setServerMode({ configPath, enable, interfaces = os.networkInterfaces(), stateDir, env = process.env, kernelOwned = false, onRestart } = {}) {
  if (!configPath) {
    return { ok: false, reason: 'no-config-path', error: 'No kernel config.json path is available.' };
  }
  const cfg = readJsonSafe(configPath);
  if (!enable) {
    writeHost(configPath, cfg, '127.0.0.1');
    const restart = await onRestart?.();
    return { ok: true, enabled: false, host: '127.0.0.1', restart };
  }
  if (!hasTlsConfig(cfg)) {
    return {
      ok: false,
      reason: 'no-tls',
      error: 'TLS is not configured in config.json. Configure "tls" (e.g. via provision-server-box.mjs) before enabling Server mode.',
    };
  }
  if (!hasAccessToken({ stateDir, env, kernelOwned })) {
    return {
      ok: false,
      reason: 'no-access-token',
      error: `The kernel refuses a LAN bind without a remote access token. Put one in ${stateDir ? path.join(stateDir, 'access-token') : '<stateDir>/access-token'}${kernelOwned ? ' (or set GLMPS_ACCESS_TOKEN)' : ''} first.`,
    };
  }
  const { file: certFile, cert } = readServerCert({ tls: cfg.tls, stateDir });
  if (!cert) {
    return {
      ok: false,
      reason: 'no-server-cert',
      error: `No readable server certificate at ${certFile ?? '<stateDir>/tls/server.pem'}. Run node scripts/provision-server-box.mjs --apply first.`,
    };
  }
  const candidates = listLanIpv4(interfaces);
  if (!candidates.length) {
    return {
      ok: false,
      reason: 'no-lan-ip',
      error: 'No private LAN IPv4 address was found on this machine.',
    };
  }
  const lanIp = candidates.find((ip) => cert.checkIP(ip) === ip);
  if (!lanIp) {
    return {
      ok: false,
      reason: 'cert-not-covering',
      error: `The server certificate covers none of this machine's LAN addresses (${candidates.join(', ')}). Rerun node scripts/provision-server-box.mjs --apply to reissue it.`,
    };
  }
  writeHost(configPath, cfg, lanIp);
  const restart = await onRestart?.();
  return { ok: true, enabled: true, host: lanIp, restart };
}

// The tray handler, kept out of main.js so it is testable without Electron.
export function createServerModeToggle({ configPath, stateDir, env, interfaces, kernelOwned = () => false, restartKernel, retryNow, notify, refresh, set = setServerMode }) {
  return async ({ checked }) => {
    const res = await set({
      configPath,
      enable: checked,
      stateDir,
      env,
      kernelOwned: Boolean(kernelOwned()),
      interfaces: typeof interfaces === 'function' ? interfaces() : interfaces,
      onRestart: async () => {
        const r = await restartKernel();
        if (r?.ok) return { via: 'restart' };
        // A kernel that is not answering cannot take /api/restart; ask Windows to start the service, which reads the new config.
        retryNow();
        return { via: 'service-start', message: r?.message };
      },
    });
    if (!res.ok) notify('Could not change Server mode', res.error, 'error');
    else if (res.restart?.via === 'service-start') {
      notify(
        `Server mode ${res.enabled ? 'on' : 'off'}: kernel was not answering`,
        `Saved host ${res.host}. Asked Windows to start the kernel service so it picks this up (${res.restart.message ?? 'no reply'}).`,
        'warn',
      );
    }
    refresh();
    return res;
  };
}

export function staleHostNotice(mode) {
  if (!mode?.enabled || mode.hostOnMachine) return null;
  return {
    title: 'Server mode address is no longer on this computer',
    body: `config.json binds ${mode.host}, which no network adapter has now (a DHCP change?). Turn Server mode off and on again from the tray to pick the current address.`,
  };
}
