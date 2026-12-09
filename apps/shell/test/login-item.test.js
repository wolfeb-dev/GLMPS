// apps/shell/test/login-item.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldReconcileLoginItem, loginStartPlan, loginStartIsOn } from '../src/lib/login-item.js';

test('never reconciles when launch-at-login is not available (dev/smoke, or non-Windows)', () => {
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: false, desired: true, current: false }), false);
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: false, desired: false, current: true }), false);
});

test('reconciles when the Run-key does not yet match the desired setting', () => {
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: true, desired: true, current: false }), true);
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: true, desired: false, current: true }), true);
});

test('does nothing once the Run-key already matches the desired setting', () => {
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: true, desired: true, current: true }), false);
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: true, desired: false, current: false }), false);
});

test('a missing/undefined current reads as false, not a crash', () => {
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: true, desired: true, current: undefined }), true);
  assert.equal(shouldReconcileLoginItem({ canLaunchAtLogin: true, desired: false, current: undefined }), false);
});

// Card glmps-2-0-269: a Mac login start opens hidden in the menu bar, as a
// Windows one starts in the tray. Electron's macOS login item cannot pass
// --hidden, so on darwin the toggle writes a per-user LaunchAgent instead.
const MAC_EXEC = '/Applications/GLMPS 2.0.app/Contents/MacOS/GLMPS 2.0';

test('on a Mac, launch at login is a LaunchAgent that opens the app with --hidden', () => {
  const p = loginStartPlan({ platform: 'darwin', on: true, execPath: MAC_EXEC, home: '/Users/u' });
  assert.equal(p.kind, 'launch-agent');
  assert.equal(p.file, '/Users/u/Library/LaunchAgents/dev.glmps.shell2.plist');
  assert.match(p.content, /<key>Label<\/key>\s*<string>dev\.glmps\.shell2<\/string>/);
  const args = [...p.content.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]).slice(1);
  assert.deepEqual(args, ['/usr/bin/open', '-g', '-a', '/Applications/GLMPS 2.0.app', '--args', '--hidden']);
  assert.match(p.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.equal(loginStartPlan({ platform: 'darwin', on: false, execPath: MAC_EXEC, home: '/Users/u' }).content, null, 'off removes the file');
});

test('the plist escapes an app path with XML-special characters', () => {
  const p = loginStartPlan({ platform: 'darwin', on: true, execPath: '/Users/u/Apps/A&B <x>.app/Contents/MacOS/A', home: '/Users/u' });
  assert.ok(p.content.includes('/Users/u/Apps/A&amp;B &lt;x&gt;.app'));
});

test('on Windows, launch at login stays the Electron Run-key entry with --hidden', () => {
  assert.deepEqual(loginStartPlan({ platform: 'win32', on: true, execPath: 'C:/x/GLMPS 2.0.exe', home: 'C:/Users/u' }),
    { kind: 'electron', settings: { openAtLogin: true, args: ['--hidden'] } });
});

test('whether launch at login is on reads the LaunchAgent on a Mac and the Run-key on Windows', () => {
  assert.equal(loginStartIsOn({ platform: 'darwin', agentExists: true, current: { openAtLogin: false } }), true);
  assert.equal(loginStartIsOn({ platform: 'darwin', agentExists: false, current: { openAtLogin: true } }), false);
  assert.equal(loginStartIsOn({ platform: 'win32', agentExists: true, current: { executableWillLaunchAtLogin: false } }), false);
  assert.equal(loginStartIsOn({ platform: 'win32', current: { executableWillLaunchAtLogin: true } }), true);
});
