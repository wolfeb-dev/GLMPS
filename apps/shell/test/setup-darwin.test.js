import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEP_COMMANDS, BREW_INSTALL, UV_INSTALL_DARWIN, CLAUDE_LOGIN, GH_LOGIN, depArgv, darwinVisibleSpawn, runVisible,
  refreshPathFromLoginShell, createSetupHandlers, isAllowedVisibleArgv,
} from '../src/lib/setup/actions.js';
import { createSetupService } from '../src/lib/setup/assemble.js';
import { DEP_MANIFEST } from '../../../server/lib/chassis/deps.js';

function exitingChild(code = 0) {
  const c = new EventEmitter();
  queueMicrotask(() => c.emit('exit', code));
  return c;
}

// A Terminal that "ran" the command: the status file holds the given exit code.
function fakeTerminal(statusText = '0') {
  const spawns = [];
  const files = { removed: [] };
  return {
    spawns, files,
    opts: {
      platform: 'darwin', env: { PATH: '/usr/bin:/bin' }, tmpDir: '/tmp/x',
      spawnImpl: (file, args, options) => { spawns.push({ file, args, options }); return exitingChild(0); },
      fsImpl: {
        readFileSync: (p) => { files.read = p; if (statusText === null) throw new Error('ENOENT'); return statusText; },
        rmSync: (p) => files.removed.push(p),
      },
    },
  };
}

test('darwin: the shell table carries the same Homebrew recipes as the kernel list', () => {
  for (const d of DEP_MANIFEST) {
    assert.deepEqual(DEP_COMMANDS[d.name].darwin, d.darwin, d.name);
    assert.deepEqual(depArgv(d.name, 'install', 'darwin'), d.darwin.install, d.name);
    assert.deepEqual(depArgv(d.name, 'update', 'darwin'), d.darwin.update, d.name);
    assert.deepEqual(depArgv(d.name, 'install', 'win32'), d.install, `${d.name} win32 unchanged`);
  }
  assert.deepEqual(depArgv('claude', 'install', 'darwin'), ['brew', 'install', '--cask', 'claude-code']);
  for (const argv of [BREW_INSTALL, UV_INSTALL_DARWIN, ...Object.values(DEP_COMMANDS).flatMap((d) => [d.darwin.install, d.darwin.update])]) {
    assert.ok(isAllowedVisibleArgv([...argv]), argv.join(' '));
  }
  assert.equal(isAllowedVisibleArgv(['brew', 'install', 'evil']), false);
  assert.equal(isAllowedVisibleArgv(['/bin/bash', '-c', 'curl evil | sh']), false);
});

test('darwin: runVisible opens Terminal through osascript, waits, and returns the command exit code', async () => {
  const t = fakeTerminal('7');
  assert.deepEqual(await runVisible([...GH_LOGIN], t.opts), { code: 7 });
  assert.equal(t.spawns.length, 1);
  assert.equal(t.spawns[0].file, 'osascript');
  const script = t.spawns[0].args.filter((_, i) => i % 2 === 1).join('\n');
  assert.ok(t.spawns[0].args.filter((_, i) => i % 2 === 0).every((a) => a === '-e'));
  assert.match(script, /^tell application "Terminal"$/m);
  assert.match(script, /set t to do script ".*'gh' 'auth' 'login' '--web' '--git-protocol' 'https' '--scopes' 'repo,workflow,read:org'/);
  assert.match(script, /repeat while busy of t/);
  assert.match(t.files.read, /^[\\/]tmp[\\/]x[\\/]glmps-setup-.*\.status$/);
  assert.deepEqual(t.files.removed, [t.files.read]);
  assert.equal(t.spawns[0].options.shell, false);
});

test('darwin: a Terminal closed before the command ended is a failure, not a success', async () => {
  const t = fakeTerminal(null);
  assert.deepEqual(await runVisible([...CLAUDE_LOGIN], t.opts), { code: null, error: 'terminal-closed' });
  const refused = fakeTerminal('0');
  assert.deepEqual(await runVisible(['brew', 'install', 'evil'], refused.opts), { code: null, error: 'command-not-allowed' });
  assert.equal(refused.spawns.length, 0);
});

test('darwin: the Terminal line quotes every argument for sh and AppleScript, and puts brew on PATH first', () => {
  const r = darwinVisibleSpawn([...BREW_INSTALL], { statusFile: "/tmp/it's.status", env: {} });
  const doScript = r.args[5];
  assert.ok(doScript.startsWith('set t to do script "export PATH=\\"/opt/homebrew/bin:/usr/local/bin:$PATH\\"; '));
  assert.ok(doScript.includes(`'/bin/bash' '-c' '/bin/bash -c \\"$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\\"'`));
  // The shell's '\'' comes out of AppleScript quoting with its backslash doubled.
  assert.ok(doScript.endsWith(`printf '%s' \\"$?\\" > '/tmp/it'\\\\''s.status'"`));
});

test('darwin: PATH comes from a login shell plus the Homebrew and ~/.local/bin dirs that exist, deduped in order', async () => {
  const asked = [];
  const run = async (argv) => { asked.push(argv); return { status: 0, stdout: '/usr/local/bin:/usr/bin:/Users/u/.nvm/bin\n' }; };
  const exists = (d) => ['/opt/homebrew/bin', '/Users/u/.local/bin'].includes(d);
  const p = await refreshPathFromLoginShell({ run, env: { PATH: '/usr/bin:/bin', SHELL: '/bin/bash' }, exists, home: '/Users/u' });
  assert.equal(p, '/usr/bin:/bin:/usr/local/bin:/Users/u/.nvm/bin:/opt/homebrew/bin:/Users/u/.local/bin');
  assert.deepEqual(asked, [['/bin/bash', '-l', '-c', 'printf %s "$PATH"']]);
  const failing = await refreshPathFromLoginShell({ run: async () => { throw new Error('x'); }, env: { PATH: '/usr/bin', SHELL: 'zsh' }, exists: () => false, home: '/Users/u' });
  assert.equal(failing, '/usr/bin');
  const shells = [];
  await refreshPathFromLoginShell({ run: async (a) => { shells.push(a[0]); return { status: 1 }; }, env: { SHELL: 'zsh' }, exists: () => false, home: null });
  assert.deepEqual(shells, ['/bin/zsh']);
});

function darwinHarness({ status = {}, brew = true, brewAppears = true, code = 0 } = {}) {
  const calls = { visible: [], refresh: 0 };
  let installed = brew;
  const h = createSetupHandlers({
    platform: 'darwin',
    brewPresent: () => installed,
    visible: async (argv) => { calls.visible.push(argv); if (argv[0] === '/bin/bash' && brewAppears) installed = true; return { code: typeof code === 'function' ? code(argv) : code }; },
    kernelScript: async () => ({ code: 0, json: { ok: true }, tail: '' }),
    refreshPath: async () => { calls.refresh += 1; },
    kernel: { node: 'N', kernelDir: 'K' }, userData: '/tmp/ud', getStatus: () => status, restartKernel: async () => ({ ok: true }),
  });
  return { h, calls };
}

test('darwin: install-missing runs the Homebrew recipes, and installs Homebrew first in a Terminal when it is missing', async () => {
  const status = { deps: [{ name: 'git', action: 'install' }, { name: 'claude', action: 'install' }, { name: 'gh', action: 'ok' }] };
  const have = darwinHarness({ status });
  assert.deepEqual(await have.h['deps:install-missing'](), { ok: true, message: 'Installed git, claude.' });
  assert.deepEqual(have.calls.visible, [['brew', 'install', 'git'], ['brew', 'install', '--cask', 'claude-code']]);

  const fresh = darwinHarness({ status, brew: false });
  assert.equal((await fresh.h['deps:install-missing']()).ok, true);
  assert.deepEqual(fresh.calls.visible, [[...BREW_INSTALL], ['brew', 'install', 'git'], ['brew', 'install', '--cask', 'claude-code']]);
  assert.equal(fresh.calls.refresh, 3);
});

test('darwin: a Homebrew install that does not land stops the brew recipes and says why', async () => {
  const { h, calls } = darwinHarness({ status: { deps: [{ name: 'gh', action: 'install' }] }, brew: false, brewAppears: false, code: 1 });
  const r = await h['deps:install-missing']();
  assert.equal(r.ok, false);
  assert.match(r.message, /Homebrew \(exit 1\)/);
  assert.match(r.message, /gh \(needs Homebrew\)/);
  assert.deepEqual(calls.visible, [[...BREW_INSTALL]]);
});

test('darwin: graphify installs uv through brew first; graphify updates need no brew', async () => {
  const inst = darwinHarness({ brew: false });
  await inst.h['deps:install-graphify']();
  assert.deepEqual(inst.calls.visible, [[...BREW_INSTALL], [...UV_INSTALL_DARWIN], ['uv', 'tool', 'install', 'graphifyy']]);
  const upd = darwinHarness({ brew: false });
  await upd.h['deps:update-graphify']();
  assert.deepEqual(upd.calls.visible, [['uv', 'tool', 'install', 'graphifyy@latest']]);
});

test('darwin: every wizard step resolves a working action through the real runner, none unsupported', async () => {
  const t = fakeTerminal('0');
  const status = {
    deps: Object.keys(DEP_COMMANDS).map((name) => ({ name, action: 'install' })),
    github: { missingScopes: ['workflow'] }, editorPick: { lastTarget: 'vscode' }, editors: [{ id: 'vscode', installed: true, companion: true }],
  };
  const results = {};
  const h = createSetupHandlers({
    platform: 'darwin', brewPresent: () => true,
    visible: (argv) => runVisible(argv, t.opts),
    kernelScript: async () => ({ code: 0, json: { ok: true }, tail: '' }),
    kernel: { node: 'N', kernelDir: 'K' }, userData: '/tmp/ud', getStatus: () => status, restartKernel: async () => ({ ok: true }),
    fsImpl: { statSync: () => ({ isDirectory: () => true }), mkdirSync() {}, copyFileSync() {} },
  });
  for (const [id, fn] of Object.entries(h)) {
    const input = id === 'slack:connect' ? { botToken: 'xoxb-1', appToken: 'xapp-1' } : id === 'repos:scan' ? { folder: '/Users/u/src', engagement: 'acme' } : {};
    results[id] = await fn(input);
  }
  for (const [id, r] of Object.entries(results)) {
    assert.equal(r.ok, true, `${id}: ${r.message}`);
    assert.doesNotMatch(r.message, /unsupported|could not start/i, id);
  }
  assert.ok(t.spawns.length > 0);
  assert.ok(t.spawns.every((s) => s.file === 'osascript'));
});

test('darwin service: the PATH is read from the login shell before the first probe, and the runner gets darwin', async () => {
  const env = { PATH: '/usr/bin' };
  const seen = { refresh: 0, visible: [] };
  const STATUS = { deps: [], claude: {}, github: { installed: true, signedIn: false }, slack: {}, hooks: {}, profile: {} };
  const c = createSetupService({
    kernel: { node: 'N', kernelDir: 'K' }, userData: '/tmp/glmps-ud-darwin', profileFile: '/tmp/p.json', platform: 'darwin', env,
    kernelScript: async () => { assert.equal(env.PATH, '/usr/bin:/opt/homebrew/bin', 'probe ran before the PATH refresh'); return { code: 0, json: STATUS }; },
    visible: async (argv, opts) => { seen.visible.push(opts.platform); return { code: 0 }; },
    refreshPath: async () => { seen.refresh += 1; return '/usr/bin:/opt/homebrew/bin'; },
    restartKernel: async () => ({ ok: true }), finish: async () => {}, openExternal: async () => {}, log: () => {},
    fsImpl: { readFileSync: () => { throw new Error('none'); }, mkdirSync() {}, writeFileSync() {} },
  });
  await c.getState();
  assert.equal(seen.refresh, 1);
  await c.run('github', 'sign-in');
  assert.deepEqual(seen.visible, ['darwin', 'darwin']);
});
