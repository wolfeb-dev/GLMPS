// Card glmps-2-0-267: what the desktop app does differently on macOS, decided
// once in a pure module so every darwin branch runs in the Windows gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hostsInAppKernel, kernelNodeName, canLaunchAtLogin, loginItemSettings, canStartKernel, hasWindowsService,
  appIconFile, trayIconFile, appMenuTemplate, killProcessTree, kernelSpawnOptions,
} from '../src/lib/platform-shell.js';

test('the in-app kernel runs on Windows and macOS only', () => {
  assert.equal(hostsInAppKernel('win32'), true);
  assert.equal(hostsInAppKernel('darwin'), true);
  assert.equal(hostsInAppKernel('linux'), false);
});

test('the bundled node binary is node.exe on Windows and node on macOS', () => {
  assert.equal(kernelNodeName('win32'), 'node.exe');
  assert.equal(kernelNodeName('darwin'), 'node');
});

test('launch at login is offered on packaged Windows and macOS builds only', () => {
  assert.equal(canLaunchAtLogin({ isPackaged: true, platform: 'win32' }), true);
  assert.equal(canLaunchAtLogin({ isPackaged: true, platform: 'darwin' }), true);
  assert.equal(canLaunchAtLogin({ isPackaged: false, platform: 'darwin' }), false);
  assert.equal(canLaunchAtLogin({ isPackaged: true, platform: 'linux' }), false);
});

// Windows writes a Run-key entry with --hidden; macOS ignores args (app.md:
// args is Windows-only), so the Mac login item carries none.
test('login item settings: Run-key args on Windows, a plain Electron login item on macOS', () => {
  assert.deepEqual(loginItemSettings({ platform: 'win32', openAtLogin: true }), { openAtLogin: true, args: ['--hidden'] });
  assert.deepEqual(loginItemSettings({ platform: 'darwin', openAtLogin: true }), { openAtLogin: true });
  assert.deepEqual(loginItemSettings({ platform: 'darwin', openAtLogin: false }), { openAtLogin: false });
});

test('the supervisor may start a loopback kernel on Windows and macOS', () => {
  assert.equal(canStartKernel({ isLoopback: true, platform: 'win32' }), true);
  assert.equal(canStartKernel({ isLoopback: true, platform: 'darwin' }), true);
  assert.equal(canStartKernel({ isLoopback: false, platform: 'darwin' }), false);
  assert.equal(canStartKernel({ isLoopback: true, platform: 'linux' }), false);
});

test('D2: only Windows has a kernel service', () => {
  assert.equal(hasWindowsService('win32'), true);
  assert.equal(hasWindowsService('darwin'), false);
});

test('icons: .ico on Windows; png app icon and Template tray images on macOS', () => {
  assert.equal(appIconFile('win32'), 'icon.ico');
  assert.equal(appIconFile('darwin'), 'icon.png');
  assert.equal(trayIconFile('tray-up', 'win32'), 'tray-up.ico');
  // Electron treats a file name ending in Template as a macOS template image
  // and picks up the @2x sibling on its own.
  assert.equal(trayIconFile('tray-down', 'darwin'), 'tray-downTemplate.png');
});

test('app menu: none on Windows; on macOS the app, edit and window roles so Cmd+C/V/Q work', () => {
  assert.equal(appMenuTemplate({ platform: 'win32', appName: 'GLMPS 2.0' }), null);
  const m = appMenuTemplate({ platform: 'darwin', appName: 'GLMPS 2.0' });
  assert.deepEqual(m.map((x) => x.role), ['appMenu', 'editMenu', 'windowMenu']);
  assert.equal(m[0].label, 'GLMPS 2.0');
});

test('the kernel child is its own process group on macOS so quit can kill the whole tree', () => {
  assert.equal(kernelSpawnOptions('win32').detached, false);
  assert.equal(kernelSpawnOptions('darwin').detached, true);
});

test('killProcessTree: taskkill /T on Windows', () => {
  const spawned = [];
  killProcessTree(42, { platform: 'win32', spawnImpl: (f, a, o) => { spawned.push([f, a, o.windowsHide]); return { on() {} }; }, processKill: () => assert.fail('no signal on win32') });
  assert.deepEqual(spawned, [['taskkill', ['/PID', '42', '/T', '/F'], true]]);
});

test('killProcessTree: SIGTERM to the process group on macOS, never taskkill', () => {
  const sent = [];
  killProcessTree(42, { platform: 'darwin', spawnImpl: () => assert.fail('no taskkill on darwin'), processKill: (pid, sig) => sent.push([pid, sig]) });
  assert.deepEqual(sent, [[-42, 'SIGTERM']]);
});

test('killProcessTree: falls back to the pid itself when the group is gone or not a leader', () => {
  const sent = [];
  const processKill = (pid, sig) => { sent.push([pid, sig]); if (pid < 0) throw Object.assign(new Error('no group'), { code: 'ESRCH' }); };
  killProcessTree(42, { platform: 'darwin', spawnImpl: () => assert.fail('no taskkill'), processKill });
  assert.deepEqual(sent, [[-42, 'SIGTERM'], [42, 'SIGTERM']]);
  assert.doesNotThrow(() => killProcessTree(7, { platform: 'darwin', spawnImpl: null, processKill: () => { throw new Error('gone'); } }));
});

// main.js, tray.js and the windows import electron, so they are not run here;
// this pins that each reads its platform answer from platform-shell.js.
import fs from 'node:fs';
import path from 'node:path';
const SRC = path.resolve(import.meta.dirname, '..', 'src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

test('main.js asks platform-shell.js, never a bare win32 check, for every Mac decision', () => {
  const text = read('main.js');
  assert.doesNotMatch(text, /process\.platform === 'win32'|'node\.exe'/);
  assert.match(text, /canStart: canStartKernel\(\{ isLoopback: kernel\.isLoopback, platform: process\.platform \}\)/);
  assert.match(text, /const canLaunchAtLogin = canLaunchAtLoginOn\(\{ isPackaged: app\.isPackaged, platform: process\.platform \}\)/);
  // card glmps-2-0-269: the login start goes through loginStartPlan (a Mac LaunchAgent with --hidden)
  assert.match(text, /const plan = loginStartPlan\(\{ platform: process\.platform, on, execPath: process\.execPath, home: os\.homedir\(\) \}\);/);
  assert.match(text, /if \(plan\.kind === 'electron'\) app\.setLoginItemSettings\(plan\.settings\);/);
  assert.match(text, /const menu = appMenuTemplate\(\{ platform: process\.platform, appName: app\.name \}\);/);
  assert.match(text, /createKernelStarter\(\{ startService: .*, host: kernelHost, platform: process\.platform \}\)/);
  assert.match(text, /kernelNodeName\(process\.platform\)/);
});

test('window, setup and tray icons come from the platform icon names, not a hard-coded .ico', () => {
  assert.doesNotMatch(read('shell-window.js'), /'icon\.ico'/);
  assert.doesNotMatch(read('setup-window.js'), /'icon\.ico'/);
  assert.doesNotMatch(read('tray.js'), /\.ico`/);
  assert.match(read('shell-window.js'), /appIconFile\(process\.platform\)/);
  assert.match(read('setup-window.js'), /appIconFile\(process\.platform\)/);
  assert.match(read('tray.js'), /trayIconFile\(name, platform\)/);
});

// app.md: executableWillLaunchAtLogin is Windows-only; on macOS openAtLogin
// is exact, since a Mac login item carries no args to mismatch.
test('the current login item state is read per platform', async () => {
  const { loginItemIsOn } = await import('../src/lib/platform-shell.js');
  assert.equal(loginItemIsOn({ executableWillLaunchAtLogin: true, openAtLogin: false }, 'win32'), true);
  assert.equal(loginItemIsOn({ openAtLogin: true }, 'darwin'), true);
  assert.equal(loginItemIsOn({ executableWillLaunchAtLogin: true, openAtLogin: false }, 'darwin'), false);
});

test('macOS: a Dock click shows the window, and quit stops the app kernel', () => {
  const text = read('main.js');
  assert.match(text, /app\.on\('activate', \(\) => shellWin\?\.showWindow\(\)\);/);
  assert.match(text, /app\.on\('before-quit', [\s\S]*?kernelHost\?\.stop\(\);/);
  // card glmps-2-0-269, seen on a real Mac: activate arrives while quit destroys the window
  assert.match(read('shell-window.js'), /function showWindow\(\) \{\s*\r?\n(?:\s*\/\/.*\r?\n)*\s*if \(win\.isDestroyed\(\)\) return;/);
});

test('the copy and the shortcuts are given the running platform at every call site', () => {
  const main = read('main.js');
  assert.match(main, /hungNotice\(\{ kernelOwned: kernelOwned\(\), platform: process\.platform \}\)/);
  assert.match(main, /offlineView\(snap, \{ kernelUrl: kernel\.url, serviceName, platform: process\.platform \}\)/);
  assert.match(main, /closeNotice\(\{ kernelOwned: kernelOwned\(\), platform: process\.platform \}\)/);
  assert.match(main, /kernelOwned: kernelOwned\(\),\r?\n\s*platform: process\.platform,\r?\n/);
  const win = read('shell-window.js');
  assert.equal((win.match(/matchShortcut\(input\)/g) ?? []).length, 0);
  assert.equal((win.match(/matchShortcut\(input, \{ platform: process\.platform \}\)/g) ?? []).length, 4);
  assert.match(win, /offlineView\(effectiveSnapshot\(\), \{ kernelUrl: kernel\.url, serviceName, slackVisible, platform: process\.platform \}\)/);
});

// Card glmps-2-0-263: a Mac app opened from Finder or the Dock gets launchd's
// bare PATH, so the in-app kernel could not see Homebrew-installed claude, gh
// or uv tools until the setup wizard ran again.
test('adoptLoginShellPath: on macOS the app takes the login-shell PATH before the kernel starts', async () => {
  const { adoptLoginShellPath } = await import('../src/lib/platform-shell.js');
  const env = { PATH: '/usr/bin:/bin' };
  const calls = [];
  const refresh = async (opts) => { calls.push(opts); return '/usr/bin:/bin:/opt/homebrew/bin'; };
  assert.equal(await adoptLoginShellPath({ platform: 'darwin', env, refresh }), true);
  assert.equal(env.PATH, '/usr/bin:/bin:/opt/homebrew/bin');
  assert.equal(calls[0].env, env);
});

test('adoptLoginShellPath: Windows keeps its PATH and never runs a shell', async () => {
  const { adoptLoginShellPath } = await import('../src/lib/platform-shell.js');
  const env = { PATH: 'C:\Windows' };
  let ran = false;
  assert.equal(await adoptLoginShellPath({ platform: 'win32', env, refresh: async () => { ran = true; return 'x'; } }), false);
  assert.equal(env.PATH, 'C:\Windows');
  assert.equal(ran, false);
});

test('adoptLoginShellPath: a failing or empty login shell leaves PATH as it was', async () => {
  const { adoptLoginShellPath } = await import('../src/lib/platform-shell.js');
  const env = { PATH: '/usr/bin' };
  assert.equal(await adoptLoginShellPath({ platform: 'darwin', env, refresh: async () => { throw new Error('boom'); } }), false);
  assert.equal(await adoptLoginShellPath({ platform: 'darwin', env, refresh: async () => '' }), false);
  assert.equal(env.PATH, '/usr/bin');
});

test('main.js adopts the login-shell PATH before it builds the kernel host', () => {
  const text = read('main.js');
  const adopt = text.indexOf('await adoptLoginShellPath({ platform: process.platform, env: process.env, refresh: refreshPathFromLoginShell');
  assert.ok(adopt > 0, 'main.js calls adoptLoginShellPath');
  assert.ok(adopt < text.indexOf('createKernelHost({'), 'before the kernel host exists');
});
