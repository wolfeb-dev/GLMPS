// The in-app kernel (glmps-2-0-59, amends D26). On a machine where the GLMPS2
// service is not installed, the packaged shell runs the kernel as its own
// child, so the installer works anywhere. Where the service exists it always
// wins and this module never spawns anything.
//
// Two sources: the kernel bundled in resources/kernel, or (card
// glmps-2-0-runtime-12) a source checkout named in settings, which is what
// the operator's PC runs so a deploy stays "fast-forward, then restart".
//
// The only other file besides service-control.js allowed near the kernel's
// process: it starts node on the kernel's server entry and kills that child's
// own tree (taskkill on Windows, its process group on macOS), nothing else.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasWindowsService, hostsInAppKernel, kernelNodeName, kernelSpawnOptions, killProcessTree } from './platform-shell.js';

// The kernel's supervised-restart exit code (server/lib/kernel/service-mode.js).
const RESTART_EXIT_CODE = 75;
const NO_SERVICE = new Set(['not-installed', 'sc-missing']);
// The retired service's WinSW <onfailure> delays and <resetfailure>, so a
// crashed kernel comes back here exactly as it did under the service.
export const CRASH_RESPAWN_DELAYS_MS = Object.freeze([5000, 30000, 120000]);
const CRASH_RESET_MS = 3_600_000;
export const KERNEL_LOG_MAX_BYTES = 10 * 1024 * 1024;
const RESTART_WAIT_MS = 10_000;

// Not checked for existence (card glmps-2-0-214): a packaged install whose
// kernel files are gone still gets a host, so start() reports embedded-missing
// instead of the shell asking for a service install it has no source for.
export function bundledKernel({ isPackaged, platform, isLoopback, resourcesPath }) {
  if (!isPackaged || !hostsInAppKernel(platform) || !isLoopback || !resourcesPath) return null;
  return path.join(resourcesPath, 'kernel');
}

export function checkoutKernel({ isPackaged, platform, isLoopback, settings = {} }) {
  if (!isPackaged || !hostsInAppKernel(platform) || !isLoopback) return null;
  const { kernelCheckout, kernelNode, kernelAssetsDir, kernelEnv } = settings;
  if (!kernelCheckout || !kernelNode || !path.isAbsolute(kernelCheckout) || !path.isAbsolute(kernelNode)) return null;
  if (!fs.existsSync(kernelNode) || !fs.existsSync(path.join(kernelCheckout, 'server', 'server.js'))) return null;
  return { kernelDir: kernelCheckout, nodePath: kernelNode, extraEnv: { ...(kernelAssetsDir ? { GLMPS_ASSETS_DIR: kernelAssetsDir } : {}), ...kernelEnv } };
}

function seedConfig({ kernelDir, configFile, port }) {
  if (fs.existsSync(configFile)) return;
  const example = JSON.parse(fs.readFileSync(path.join(kernelDir, 'config.example.json'), 'utf8'));
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ ...example, port }, null, 2) + '\n', { flag: 'wx' });
}

function rollLog(file) {
  try {
    if (fs.statSync(file).size > KERNEL_LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
  } catch { /* no log yet, or locked: append to it as before */ }
}

// nodePath: the configured node in checkout mode, else the bundled one.
// configFile null (checkout mode): the kernel reads its own default config,
// the one the service read, and nothing is seeded.
// profileFile: the wizard's glmps.profile.json, kept in the user data dir so a
// reinstall never loses it; the kernel is told where it is once it exists.
export function createKernelHost({ kernelDir, nodePath: nodeOverride = null, stateDir, configFile, profileFile = null, extraEnv = {}, logsDir, port, env = process.env,
  platform = process.platform, spawnImpl = spawn, processKill = process.kill.bind(process),
  killImpl = (pid) => killProcessTree(pid, { platform, spawnImpl: spawn, processKill }), log = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
  isAlive = (pid) => { try { processKill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } } }) {
  const nodePath = nodeOverride ?? path.join(kernelDir, kernelNodeName(platform));
  const entry = path.join(kernelDir, 'server', 'server.js');
  // A kernel outlives an app that crashed or was force-quit (a posix process
  // group, or any Windows child), so its pid is kept where the next launch
  // can find it and adopt it.
  const pidFile = path.join(stateDir, 'in-app-kernel.pid');
  let child = null;
  let adoptedPid = null;
  let stopping = false;
  let owned = false;
  let respawnTimer = null;
  let crashes = 0;
  let startedTs = 0;

  const writePid = (pid) => {
    try { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(pidFile, `${pid}\n`); } catch (e) { log('warn', 'in-app kernel pid not recorded', { error: e.message }); }
  };
  const clearPid = () => { try { fs.rmSync(pidFile, { force: true }); } catch { /* best effort: adopt checks the pid is alive */ } };
  const adoptedAlive = () => {
    if (adoptedPid !== null && !isAlive(adoptedPid)) { adoptedPid = null; clearPid(); }
    return adoptedPid !== null;
  };

  function launch() {
    const { GLMPS_SERVICE, GLMPS_CONFIG_FILE, ...rest } = env;
    const childEnv = {
      ...rest, ...extraEnv, GLMPS_SUPERVISED: '1', GLMPS_STATE_DIR: stateDir,
      ...(configFile ? { GLMPS_CONFIG_FILE: configFile } : {}),
      ...(profileFile && fs.existsSync(profileFile) ? { GLMPS_PROFILE: profileFile } : {}),
    };
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, 'kernel.log');
    rollLog(logFile);
    const fd = fs.openSync(logFile, 'a');
    let c;
    try {
      c = spawnImpl(nodePath, [entry], { cwd: kernelDir, env: childEnv, windowsHide: true, ...kernelSpawnOptions(platform), stdio: ['ignore', fd, fd] });
    } finally {
      fs.closeSync(fd);
    }
    child = c;
    startedTs = now();
    if (c.pid) writePid(c.pid);
    c.on('error', (e) => {
      log('error', 'in-app kernel failed to start', { error: e.message });
      if (child === c) child = null;
    });
    c.on('exit', (code, signal) => {
      if (child !== c) return;
      child = null;
      clearPid();
      log(code === RESTART_EXIT_CODE ? 'info' : 'warn', 'in-app kernel exited', { code, signal });
      if (stopping) return;
      if (code === RESTART_EXIT_CODE) { start(); return; }
      if (now() - startedTs >= CRASH_RESET_MS) crashes = 0;
      const delayMs = CRASH_RESPAWN_DELAYS_MS[Math.min(crashes, CRASH_RESPAWN_DELAYS_MS.length - 1)];
      crashes += 1;
      log('warn', 'in-app kernel respawn scheduled', { delayMs, crashes });
      respawnTimer = setTimer(() => { respawnTimer = null; start(); }, delayMs);
    });
  }

  function start() {
    if (child || adoptedAlive()) return { ok: true, code: null, reason: 'embedded-running' };
    if (!fs.existsSync(nodePath) || !fs.existsSync(entry)) return { ok: false, code: null, reason: 'embedded-missing' };
    clearTimer(respawnTimer);
    respawnTimer = null;
    stopping = false;
    try {
      if (configFile) seedConfig({ kernelDir, configFile, port });
      launch();
    } catch (e) {
      log('error', 'in-app kernel could not be started', { error: e.message });
      child = null;
      return { ok: false, code: null, reason: 'embedded-spawn-failed' };
    }
    owned = true;
    return { ok: true, code: null, reason: 'embedded-started' };
  }

  function stop() {
    stopping = true;
    owned = false;
    clearTimer(respawnTimer);
    respawnTimer = null;
    if (child?.pid) killImpl(child.pid);
    else if (adoptedPid !== null) killImpl(adoptedPid);
    child = null;
    adoptedPid = null;
    clearPid();
  }

  // At launch, before the supervisor's first start: a kernel the last run left
  // behind is ours again only if its pid is alive and the kernel port listens,
  // so a reused pid with nothing on the port is never killed later.
  function adopt({ listening }) {
    if (child || adoptedPid !== null) return { adopted: false };
    let pid = NaN;
    try { pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10); } catch { return { adopted: false }; }
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) { clearPid(); return { adopted: false }; }
    if (!listening) return { adopted: false };
    adoptedPid = pid;
    owned = true;
    return { adopted: true, pid };
  }

  // The old kernel holds the port until it is gone, so the new one starts on
  // its exit; a kernel that never reports one is not waited for forever.
  function restart() {
    const old = child;
    const adopted = adoptedPid;
    stop();
    if (!old && adopted !== null) return waitGone(adopted);
    if (!old) return Promise.resolve(start());
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const go = () => {
        if (done) return;
        done = true;
        clearTimer(timer);
        resolve(start());
      };
      old.once?.('exit', go);
      timer = setTimer(go, RESTART_WAIT_MS);
    });
  }

  // An adopted kernel is not our child, so no exit event: poll until it is gone.
  function waitGone(pid) {
    const deadline = now() + RESTART_WAIT_MS;
    return new Promise((resolve) => {
      const tick = () => {
        if (isAlive(pid) && now() < deadline) { setTimer(tick, 250); return; }
        resolve(start());
      };
      setTimer(tick, 250);
    });
  }

  return {
    start,
    stop,
    restart,
    adopt,
    running: () => child !== null || adoptedAlive(),
    // True from the first start until stop, through a crash and its pending
    // respawn: what the tray and the close notice describe.
    owned: () => owned,
  };
}

// D2: a Mac has no kernel service, so nothing is asked before the app starts
// its own kernel.
export function createKernelStarter({ startService, host, platform = process.platform }) {
  return async () => {
    if (!hasWindowsService(platform)) return host ? host.start() : { ok: false, code: null, reason: 'not-installed' };
    const r = await startService();
    return host && NO_SERVICE.has(r.reason) ? host.start() : r;
  };
}
