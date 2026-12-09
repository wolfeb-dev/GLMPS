// apps/shell/src/lib/platform-shell.js
// Every place the desktop app behaves differently on macOS (card
// glmps-2-0-267, spec glmps-2-0-263 tasks 2, 4, 5). Pure, so each darwin
// branch is tested with an injected platform in the Windows gate. On a Mac
// there is no kernel service (D2): the kernel always runs inside the app.
// It starts no process itself (no-kernel-ownership.test.js): the callers
// allowed to start processes hand killProcessTree their own spawnImpl.

const IN_APP_KERNEL = new Set(['win32', 'darwin']);

export function hostsInAppKernel(platform) {
  return IN_APP_KERNEL.has(platform);
}

export function kernelNodeName(platform) {
  return platform === 'win32' ? 'node.exe' : 'node';
}

export function canLaunchAtLogin({ isPackaged, platform }) {
  return Boolean(isPackaged) && IN_APP_KERNEL.has(platform);
}

// Windows: a Run-key entry named after the AppUserModelId, started in the tray.
// macOS: Electron's login item; app.md documents args as Windows-only.
export function loginItemSettings({ platform, openAtLogin }) {
  return platform === 'win32' ? { openAtLogin, args: ['--hidden'] } : { openAtLogin };
}

// executableWillLaunchAtLogin ignores args but is Windows-only (app.md); a
// Mac login item has no args, so openAtLogin is exact there.
export function loginItemIsOn(current, platform) {
  return Boolean(platform === 'win32' ? current?.executableWillLaunchAtLogin : current?.openAtLogin);
}

export function canStartKernel({ isLoopback, platform }) {
  return Boolean(isLoopback) && IN_APP_KERNEL.has(platform);
}

export function hasWindowsService(platform) {
  return platform === 'win32';
}

export function appIconFile(platform) {
  return platform === 'win32' ? 'icon.ico' : 'icon.png';
}

// A name ending in Template makes Electron treat the png as a macOS menu-bar
// template image (monochrome, recoloured for light and dark bars).
export function trayIconFile(name, platform) {
  return platform === 'win32' ? `${name}.ico` : `${name}Template.png`;
}

// Windows runs with no menu bar. macOS always shows an application menu, and
// without the edit role Cmd+C, Cmd+V and Cmd+A do nothing in the views.
export function appMenuTemplate({ platform, appName }) {
  if (platform !== 'darwin') return null;
  return [{ label: appName, role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }];
}

// detached on posix makes the child a process-group leader, so killing -pid
// takes its descendants too. On Windows detached would open a console.
export function kernelSpawnOptions(platform) {
  return { detached: platform !== 'win32' };
}

// Kill one child and its descendants, never anything by image name.
export function killProcessTree(pid, { platform = process.platform, spawnImpl, processKill = process.kill.bind(process) }) {
  if (platform === 'win32') {
    spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    return;
  }
  try { processKill(-pid, 'SIGTERM'); return; } catch { /* not a group leader, or the group is gone */ }
  try { processKill(pid, 'SIGTERM'); } catch { /* already gone */ }
}

// A Mac app opened from Finder or the Dock gets launchd's bare PATH, so the
// in-app kernel would not see Homebrew-installed claude, gh or uv tools.
// The caller hands in the wizard's login-shell reader; this module runs no
// process itself. Fail open: an error or empty answer keeps the PATH.
export async function adoptLoginShellPath({ platform, env, refresh, log = () => {} }) {
  if (platform !== 'darwin') return false;
  let next = '';
  try { next = String((await refresh({ env })) ?? '').trim(); } catch (e) { log('warn', 'login-shell PATH not read', { error: e?.message }); }
  if (!next) return false;
  env.PATH = next;
  return true;
}
