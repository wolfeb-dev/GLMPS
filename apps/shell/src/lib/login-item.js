// apps/shell/src/lib/login-item.js
// Whether the shell should rewrite the Windows Run-key login item this
// launch. Pure: the read (app.getLoginItemSettings) and the write
// (app.setLoginItemSettings) both stay in main.js, which is not a pure
// module (it imports electron); this is only the decision between them.
//
// getLoginItemSettings()'s openAtLogin compares against the args it is
// called with (empty by default, per app.md) - it would have to be called
// with { args: ['--hidden'] } to match the entry setLaunchAtLogin actually
// writes, or it always reads as a mismatch and reconciles on every launch.
// executableWillLaunchAtLogin sidesteps that entirely: it ignores args and
// reports whether the executable would launch at login with any arguments,
// which is exactly what this app's own single managed Run-key entry needs.
import path from 'node:path';
import { loginItemIsOn, loginItemSettings } from './platform-shell.js';

export function shouldReconcileLoginItem({ canLaunchAtLogin, desired, current }) {
  return Boolean(canLaunchAtLogin) && Boolean(current) !== Boolean(desired);
}

// Card glmps-2-0-269: a Mac login start must open hidden in the menu bar, as
// Windows starts in the tray. Electron's macOS login item takes no args and
// openAsHidden is deprecated on macOS 13+, so on darwin the launch-at-login
// toggle writes (or removes) a per-user LaunchAgent that opens the app bundle
// with --hidden. Windows keeps Electron's Run-key entry.
export const LAUNCH_AGENT_LABEL = 'dev.glmps.shell2';

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function launchAgentPlist(appBundle) {
  const args = ['/usr/bin/open', '-g', '-a', appBundle, '--args', '--hidden'];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => `    <string>${xml(a)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// execPath is <bundle>.app/Contents/MacOS/<name> on a Mac.
export function loginStartPlan({ platform, on, execPath, home }) {
  if (platform !== 'darwin') return { kind: 'electron', settings: loginItemSettings({ platform, openAtLogin: on }) };
  const appBundle = path.posix.dirname(path.posix.dirname(path.posix.dirname(execPath)));
  const file = path.posix.join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
  return { kind: 'launch-agent', file, content: on ? launchAgentPlist(appBundle) : null };
}

export function loginStartIsOn({ platform, agentExists = false, current }) {
  return platform === 'darwin' ? Boolean(agentExists) : loginItemIsOn(current, platform);
}
