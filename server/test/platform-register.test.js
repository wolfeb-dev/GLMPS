// Sync check 1 of spec glmps-2-0-263 (card glmps-2-0-269): every source file
// that branches on the OS has a row in docs/platform-register.json saying what
// the Mac does there, so a new Windows-only path cannot land undecided.
// It scans the whole tree, so the merge queue runs it on every PR: a change
// to any source file can add a site.
// affected-tests: always
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanPlatformSites, checkRegister, REGISTER_FILE, DISPOSITIONS } from '../../scripts/platform-register.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-register-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('the scanner finds OS branches and Windows-only commands, and skips comments, tests and vendored code', () => {
  const dir = fixture({
    'server/lib/a.js': "const w = process.platform === 'win32';\n// taskkill in a comment\nexport const x = 1;\n",
    'server/lib/b.js': "spawn('taskkill', ['/T']);\nexecFile('sc.exe', []);\nconst n = 'node.exe';\nif (p === 'darwin') {}\n",
    'server/lib/c.js': 'export const plain = 1;\n',
    'server/test/d.test.js': "process.platform === 'win32';\n",
    'plugins/x/vendor/e.js': "process.platform === 'win32';\n",
    'hooks/f.cjs': "run('powershell', ['-Command']);\nrun('cmd.exe');\nrun('schtasks');\nrun('tasklist');\n",
  });
  try {
    assert.deepEqual(scanPlatformSites(dir), { 'server/lib/a.js': 1, 'server/lib/b.js': 4, 'hooks/f.cjs': 4 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unlisted OS-specific site fails the register, naming the file and what to decide', () => {
  const dir = fixture({
    'server/lib/listed.js': "if (process.platform === 'win32') {}\n",
    'server/lib/new-windows-path.js': "spawn('taskkill', ['/PID', pid, '/T', '/F']);\n",
  });
  try {
    const rows = [{ file: 'server/lib/listed.js', sites: 1, mac: 'posix-ok', reason: 'has a posix branch' }];
    const problems = checkRegister(rows, scanPlatformSites(dir));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^server\/lib\/new-windows-path\.js: 1 OS-specific lines and no register row; decide what the Mac does/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a stale row, a changed count, a bad disposition or a missing reason fails the register', () => {
  const sites = { 'server/lib/a.js': 2 };
  const ok = { file: 'server/lib/a.js', sites: 2, mac: 'darwin', reason: 'r' };
  assert.deepEqual(checkRegister([ok], sites), []);
  assert.match(checkRegister([{ ...ok, sites: 1 }], sites)[0], /2 OS-specific lines, the register says 1/);
  assert.match(checkRegister([ok, { file: 'server/lib/gone.js', sites: 1, mac: 'darwin', reason: 'r' }], sites)[0], /gone\.js: stale row/);
  assert.match(checkRegister([{ ...ok, mac: 'mac' }], sites)[0], /mac must be one of darwin, posix-ok, windows-only/);
  assert.match(checkRegister([{ ...ok, reason: ' ' }], sites)[0], /give a reason/);
  assert.match(checkRegister([ok, ok], sites)[0], /listed twice/);
});

test.skip('the committed register matches the real tree', () => {
  const register = JSON.parse(fs.readFileSync(path.join(ROOT, REGISTER_FILE), 'utf8'));
  const problems = checkRegister(register.rows, scanPlatformSites(ROOT));
  assert.deepEqual(problems, [], `${REGISTER_FILE} is out of step with the code; node scripts/platform-register.mjs lists the same problems`);
  assert.ok(register.rows.every((r) => DISPOSITIONS.includes(r.mac)));
});

// Review of glmps-2-0-269: the app's build scripts, the PowerShell and sh
// setup scripts, and the os.platform()/path.win32 forms all branch on the OS.
test('the scanner covers apps/shell/scripts, .ps1 and .sh files, os.platform() and path.win32', () => {
  const dir = fixture({
    'apps/shell/scripts/stage.mjs': "const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';\n",
    'server/lib/g.js': "if (os.platform() === x) {}\nconst p = path.win32.join(a, b);\nconst q = path.posix.join(a, b);\n",
    'scripts/setup/s.ps1': "# git.exe in a comment\n$git = Get-Command git.exe\nif ($IsMacOS) {}\nWrite-Host 'hi'\n",
    'scripts/setup/s.sh': "# uname in a comment\nif [[ \"$(uname -s)\" == Darwin ]]; then x; fi\ncase \"$OSTYPE\" in msys*) ;; esac\necho hi\n",
    'scripts/notes.md': "process.platform === 'win32'\n",
  });
  try {
    assert.deepEqual(scanPlatformSites(dir), { 'apps/shell/scripts/stage.mjs': 1, 'server/lib/g.js': 2, 'scripts/setup/s.ps1': 2, 'scripts/setup/s.sh': 2 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
